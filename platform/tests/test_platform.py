"""Catalog, result privacy, quota and disaster recovery regression tests."""
from pathlib import Path
import json
import tempfile
import unittest
from unittest.mock import patch

from auth_store import Store, Problem, now, DAY
from backup import snapshot
from catalog import Catalog, Change
from history import History, pack
from operations import check_admission, BASE

OWNER = dict(uid="owner",game="",room="")
OTHER = dict(uid="u123",game="",room="")
PLAYER = dict(uid="owner",bot=False,seat=0,name="Anna",delta=20,bb=10,win=True)
OPPONENT = dict(uid="u123",bot=False,seat=1,name="Ben",delta=-20,bb=10,win=False)


class Platform(unittest.TestCase):
    def setUp(self):
        tmp=tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root=Path(tmp.name)
        self.db=self.root/"accounts.db"
        self.store=Store(self.db)
        self.addCleanup(self.store.db.close)
        self.catalog=Catalog("games.test:9443")
        self.hist=History(self.store,self.catalog)

    def result(self, match="table-7", end=None):
        return dict(id=match,room="ABCDEF",players=[PLAYER,OPPONENT],ended=end or now(),
                    replays={"owner":{"hole":["As","Ah"]},"u123":{"hole":["Kc","Qc"]}})

    def test_duplicate_delivery_and_private_views(self):
        item = pack("poker",self.result())
        self.hist.accept([item,item])
        self.hist.accept([item])
        page=self.hist.personal(OWNER,{"mode":"human","game":"poker"})
        self.assertEqual(page["total"],1)
        self.assertEqual(page["summary"][0]["bb"],2)
        self.assertNotIn("uid",str(page))
        self.assertNotIn("hole",str(page))
        self.assertEqual(self.hist.replay(OTHER,"poker","table-7")["replay"]["hole"],["Kc","Qc"])
        for who,game in [(dict(OWNER,uid="absent"),"poker"),(OWNER,"gd"),
                         (dict(OWNER,game="poker",room="ZZZZZZ"),"poker")]:
            with self.assertRaises(Problem):
                self.hist.replay(who,game,"table-7")
        expired=pack("poker",self.result("old",now()-31*DAY))
        self.hist.accept([expired])
        self.assertEqual(self.hist.personal(OWNER,{"offset":"1"})["items"][0]["id"],"old")
        with self.assertRaises(Problem):
            self.hist.replay(OWNER,"poker","old")
        with patch("history.MAX_FILMS",0):
            self.hist.cleanup()
        self.assertEqual(self.hist.personal(OWNER,{})["total"],2)
        self.assertNotIn("replay_url",self.hist.personal(OWNER,{})["items"][0])

    def test_guandan_own_review_and_different_match_modes(self):
        hand=dict(id="first",room="ABCDEF",ended=now(),players=[
            dict(PLAYER,delta=2,bb=None,rank=1),dict(OPPONENT,bot=True,uid="",rank=2)],
            replay=dict(events=[1],views=[dict(advice="mine"),dict(advice="other")]))
        self.hist.accept([pack("gd",hand)])
        self.assertEqual(self.hist.replay(OWNER,"gd","first")["replay"],dict(events=[1],me=0,advice="mine"))
        self.assertEqual(self.hist.personal(OWNER,{"mode":"human"})["total"],0)
        self.assertEqual(self.hist.personal(OWNER,{"mode":"solo"})["summary"][0]["upgrades"],2)

    def test_registry_extension_has_no_card_game_dependency(self):
        extra=dict(id="board",name="棋类",title="Board",port=9100,min=2,max=2,capabilities=["rooms"])
        path=self.root/"extension.json"
        path.write_text(json.dumps([extra]))
        c=Catalog("games.test",source=path)
        self.assertEqual(c.public[0]["url"],"https://board.games.test/")
        self.assertNotIn("port",c.public[0])
        self.assertEqual(c.room_link(dict(game="board",code="QQQQQQ")),"https://board.games.test/#join=QQQQQQ")
        self.assertEqual(c.admission("board","/api/create",{},b'{}'),Change(create=True))
        for invalid in ([extra,extra],[dict(extra,id="../invalid")],[dict(extra,port=70000)]):
            path.write_text(json.dumps(invalid))
            with self.assertRaises(ValueError):
                Catalog("games.test",source=path)

    def test_admission_protects_allocations_not_reentry(self):
        room = dict(game="gd",code="ABCDEF",capacity=4,bots=0,humans=1,
                    players=[dict(PLAYER,host=True)])
        with self.assertRaises(Problem):
            check_admission(Change(create=True),"poker","owner",[room],BASE,False)
        with self.assertRaises(Problem):
            check_admission(Change(create=True),"poker","another",[room],BASE,True)
        with self.assertRaises(Problem):
            check_admission(Change("ABCDEF",fill=True),"gd","owner",[room],dict(BASE,bots=2),False)
        check_admission(Change("ABCDEF",join=True),"gd","owner",[room],dict(BASE,humans=1),True)

    def test_backup_with_live_wal_and_restore_without_live_credentials(self):
        self.store.db.execute("INSERT INTO accounts VALUES('owner','owner','Admin','unused',NULL,0,0)")
        session=self.store._issue("owner")
        self.store.issue_code()
        self.hist.accept([pack("poker",self.result())])
        copy,restore=self.root/"backup.db",self.root/"restored.db"
        snapshot(self.db,copy)
        snapshot(copy,restore,True)
        with self.assertRaises(FileExistsError):
            snapshot(copy,self.db,True)
        restored=Store(restore)
        self.addCleanup(restored.db.close)
        self.assertIsNone(restored.session(session))
        self.assertIsNotNone(self.store.session(session))
        self.assertIsNone(restored.one("SELECT * FROM codes"))
        self.assertEqual(History(restored,self.catalog).personal(OWNER,{})["total"],1)
