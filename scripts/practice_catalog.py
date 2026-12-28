"""Public flop practice curriculum. Seat indices use preflop action order.

Every row is a full book-derived range on both sides after all other players
have folded. Cash, ante and short-stack sizes are integer chips. Bet/raise
sizes in an action menu are percentages. An empty menu uses half-pot streets.
"""

# players, opener, defender, small blind, big blind, buy-in, ante, open to, re-raise to
ROUTES = {
    "btn_bb": (6, 3, 5, 1, 2, 200, 0, 5, 0),
    "nine": (9, 4, 6, 1, 2, 200, 0, 5, 13),
    "hj_btn": (6, 1, 3, 1, 2, 200, 0, 5, 17),
    "utg_co": (6, 0, 2, 1, 2, 200, 0, 5, 16),
    "early": (9, 0, 1, 1, 2, 200, 0, 5, 15),
    "heads_up": (2, 0, 1, 1, 2, 200, 0, 5, 20),
    "hu_deep": (2, 0, 1, 1, 3, 450, 0, 8, 25),
    "three": (3, 0, 2, 2, 5, 250, 0, 12, 38),
    "four": (4, 0, 1, 2, 5, 250, 0, 12, 38),
    "five": (5, 0, 2, 5, 10, 300, 1, 22, 68),
    "six": (6, 1, 3, 5, 10, 1000, 0, 25, 83),
    "seven": (7, 2, 4, 1, 3, 450, 0, 8, 25),
    "eight": (8, 3, 5, 2, 5, 250, 0, 12, 38),
    "short": (9, 4, 6, 10, 20, 400, 2, 40, 116),
    "cold5": (5, 0, 1, 1, 2, 200, 0, 5, 0),
    "cold6": (6, 0, 1, 1, 2, 200, 0, 5, 0),
    "cold7": (7, 0, 1, 1, 2, 200, 0, 5, 0),
    "cold8": (8, 0, 1, 1, 2, 200, 0, 5, 0),
    "cold9": (9, 0, 1, 1, 2, 200, 0, 5, 0),
}

# Passes through the same per-street menu parser as a player's own exercise.
MENUS = {
    "half": (),
    "dual": (("flop", (33, 75), (70,), 1, False),),
    "probe": (("flop", (25, 66), (), 0, False),),
    "raise": (("flop", (33,), (75,), 1, False),),
    "barrel": (("flop", (33,), (), 0, False), ("turn", (50, 125), (), 0, False),
               ("river", (75,), (), 0, False)),
    "river": (("flop", (33,), (), 0, False), ("turn", (66,), (), 0, False),
              ("river", (33, 100), (), 0, False)),
    "commit": (("flop", (33,), (), 1, True), ("turn", (50,), (), 0, True),
               ("river", (), (), 0, True)),
    "pressure": (("flop", (33,), (), 0, False), ("turn", (75,), (75,), 1, False),
                 ("river", (100,), (), 0, False)),
    "polar": (("flop", (33, 100), (), 0, False), ("river", (75,), (), 0, True)),
}

# Keep the first seven lines from 0.37. New lines cover related boards on
# identical settings, and repeated boards with a different tree or price.
CATALOG = {
    "wide": ("btn_bb", "2c 5d 8s", "half"),
    "threebet": ("nine", "Js 8h 4c", "half"),
    "dual": ("nine", "Js 8h 4c", "dual"),
    "connected": ("hj_btn", "Qs Tc 9c", "half"),
    "paired": ("utg_co", "Ks 7h 7c", "half"),
    "monotone": ("early", "9d 8d 6d", "half"),
    "heads_up": ("heads_up", "9s 8h 6c", "half"),
    "ace_high": ("cold9", "As 7d 2h", "dual"),
    "ace_draw": ("cold9", "As 7s 2h", "dual"),
    "ace_flush": ("cold9", "As 7s 2s", "dual"),
    "ace_pair": ("cold9", "As 7d 7h", "dual"),
    "short_broadway": ("short", "Qh Js Tc", "commit"),
    "short_dry": ("short", "Kh 8s 3d", "commit"),
    "short_wet": ("short", "8s 7s 6d", "commit"),
    "deep_low": ("hu_deep", "6s 4h 3d", "probe"),
    "deep_high": ("hu_deep", "Ad Qc 5c", "probe"),
    "three_flush": ("three", "Kh Th 3h", "river"),
    "three_wheel": ("three", "Ad 4d 2c", "river"),
    "four_mid": ("four", "Qc 9s 4h", "barrel"),
    "four_top_pair": ("four", "As Ah 3d", "barrel"),
    "four_middle_pair": ("four", "Qc 9s 9h", "barrel"),
    "five_dry": ("five", "Kh 8s 3d", "commit"),
    "five_wet": ("five", "8s 7s 6d", "commit"),
    "five_wheel": ("five", "Ad 4d 2c", "commit"),
    "six_raise": ("six", "Js 8h 4c", "raise"),
    "six_middle": ("six", "Ts 8s 4c", "raise"),
    "six_straight": ("six", "9c 8c 7h", "raise"),
    "seven_dry": ("seven", "Kh 8s 3d", "pressure"),
    "seven_wet": ("seven", "8s 7s 6d", "pressure"),
    "seven_monotone": ("seven", "Qs 7s 2s", "pressure"),
    "eight_broadway": ("eight", "Qh Js Tc", "polar"),
    "eight_ace": ("eight", "As 7s 2h", "polar"),
    "eight_pair": ("eight", "Qc 9s 9h", "polar"),
    "flat_btn": ("cold5", "Qs Tc 9c", "river"),
    "flat_mid": ("cold6", "Qs Tc 9c", "river"),
    "flat_early": ("cold7", "Qs Tc 9c", "river"),
    "flat_double": ("cold8", "As Ad Th", "probe"),
    "flat_trips": ("cold8", "8d 8s 8c", "probe"),
    "flat_flush": ("cold8", "9d 8d 6d", "probe"),
    "flat_wheel": ("cold8", "5d 4s 3c", "probe"),
}

LEGACY = tuple(CATALOG)[:7]


def definition(name, catalog=CATALOG):
    route, flop, menu = catalog[name]
    settings = [dict(street=s, bets=list(b), raises=list(r), max_raises=n, allow_all_in=a)
                for s, b, r, n, a in MENUS[menu]]
    return ROUTES[route], flop.split(), settings


def public_line(name, version, catalog=CATALOG):
    values, board, settings = definition(name, catalog)
    line = 'b2-' + '-'.join(map(str, values)) + '-' + ''.join(board) + '-' + version
    if not settings:
        return line
    fields = []
    for row in settings:
        fields.append('.'.join([str(('flop', 'turn', 'river').index(row['street']) + 3),
                                ','.join(map(str, row['bets'])), ','.join(map(str, row['raises'])),
                                str(row['max_raises']), str(int(row['allow_all_in']))]))
    return line + '~m1' + '!'.join(fields)
