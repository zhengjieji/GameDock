//! The public game registry and the capacity changes understood by each adapter.
use crate::{Error, Result};
use axum::http::HeaderMap;
use serde::Deserialize;
use serde_json::{json, Value};
use std::{collections::HashMap, path::Path};

#[derive(Default, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Adapter {
    #[default]
    Standard,
    Guandan,
    Holdem,
    Cards,
}

fn default_socket() -> String {
    "/ws".into()
}

#[derive(Deserialize)]
pub struct Spec {
    id: String,
    name: String,
    title: String,
    port: u16,
    min: u16,
    max: u16,
    #[serde(default)]
    art: Option<String>,
    #[serde(default)]
    adapter: Adapter,
    #[serde(default = "default_socket")]
    pub socket: String,
    #[serde(default, rename = "storagePrefixes")]
    pub storage_prefixes: Vec<String>,
    pub capabilities: Vec<String>,
}

pub struct Catalog {
    pub home: String,
    pub hosts: HashMap<String, String>,
    pub backends: HashMap<String, String>,
    pub specs: HashMap<String, Spec>,
    pub public: Vec<Value>,
}

pub fn valid_code(code: &str) -> bool {
    code.len() == 6
        && code
            .bytes()
            .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit())
}

fn valid_key(k: &str) -> bool {
    k.len() <= 31
        && k.starts_with(|c: char| c.is_ascii_lowercase())
        && !k.ends_with('-')
        && k.bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
}

impl Catalog {
    pub(crate) fn built_in(&self, key: &str) -> bool {
        self.specs
            .get(key)
            .is_some_and(|s| matches!(s.adapter, Adapter::Cards))
    }
    pub fn load(
        domain: &str,
        gd: Option<u16>,
        poker: Option<u16>,
        source: Option<&Path>,
    ) -> Result<Self> {
        let input = match source {
            Some(path) => std::fs::read_to_string(path)?,
            None => include_str!("../catalog.json").into(),
        };
        let entries: Vec<Spec> = serde_json::from_str(&input)?;
        if entries.is_empty() {
            return Err(Error::new(400, "Empty game catalog"));
        }
        let mut catalog = Self {
            home: format!("https://{domain}/"),
            hosts: HashMap::new(),
            backends: HashMap::new(),
            specs: HashMap::new(),
            public: Vec::new(),
        };
        for spec in entries {
            let key = &spec.id;
            let port = match key.as_str() {
                "gd" => gd,
                "poker" => poker,
                _ => None,
            }
            .unwrap_or(spec.port);
            let art = spec.art.as_ref().unwrap_or(key);
            if !valid_key(key)
                || !valid_key(art)
                || catalog.specs.contains_key(key)
                || spec.name.trim().is_empty()
                || spec.title.trim().is_empty()
                || (port == 0 && !matches!(spec.adapter, Adapter::Cards))
                || (matches!(spec.adapter, Adapter::Cards)
                    && !matches!(key.as_str(), "ddz" | "sss"))
                || spec.min == 0
                || spec.max < spec.min
                || !spec.socket.starts_with('/')
                || spec.socket.contains("//")
                || spec.socket.split('/').any(|s| matches!(s, "." | ".."))
                || !spec
                    .socket
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"/-._".contains(&c))
                || spec.storage_prefixes.iter().any(String::is_empty)
            {
                return Err(Error::new(400, "Invalid or duplicate game catalog entry"));
            }
            catalog.hosts.insert(key.clone(), format!("{key}.{domain}"));
            catalog
                .backends
                .insert(key.clone(), format!("http://127.0.0.1:{port}"));
            catalog.public.push(json!({
                "id":key,"name":spec.name,"title":spec.title,"art":art,"min":spec.min,
                "max":spec.max,"capabilities":spec.capabilities,"url":catalog.url(key),
            }));
            catalog.specs.insert(key.clone(), spec);
        }
        Ok(catalog)
    }

    pub fn url(&self, game: &str) -> String {
        format!("https://{}/", self.hosts[game])
    }

    pub(crate) fn room_link(&self, game: &str, code: &str, buy_in: Option<u64>) -> String {
        let mut link = format!("{}#join={code}", self.url(game));
        if let Some(buy_in) = buy_in.filter(|&n| n > 0) {
            link.push_str(&format!("&buyin={buy_in}"));
        }
        link
    }

    pub(crate) fn supporting<'a>(&'a self, capability: &'a str) -> impl Iterator<Item = &'a str> {
        self.public.iter().filter_map(move |entry| {
            let key = entry["id"].as_str()?;
            self.specs[key]
                .capabilities
                .iter()
                .any(|c| c == capability)
                .then_some(key)
        })
    }

    pub(crate) fn admission(
        &self,
        key: &str,
        path: &str,
        headers: &HeaderMap,
        raw: &[u8],
    ) -> Result<Option<Change>> {
        let adapter = &self.specs[key].adapter;
        if !matches!(
            (adapter, path),
            (_, "/api/create" | "/api/join")
                | (
                    Adapter::Guandan | Adapter::Cards,
                    "/api/start" | "/api/autoplay"
                )
                | (Adapter::Holdem, "/api/command")
        ) {
            return Ok(None);
        }
        let invalid = || Error::new(400, "请检查房间设置");
        let data: Value = serde_json::from_slice(raw).map_err(|_| invalid())?;
        if !data.is_object() {
            return Err(invalid());
        }

        // Match the exact field consumed by each game. In particular an unrelated
        // X-Room header must not make a new join look like an existing seat.
        let code = match (adapter, path) {
            (Adapter::Holdem, "/api/command") => {
                headers.get("x-room").and_then(|h| h.to_str().ok())
            }
            (Adapter::Holdem, "/api/join") => data["room"].as_str(),
            _ => data["code"].as_str(),
        }
        .unwrap_or_default()
        .trim()
        .to_ascii_uppercase();
        let change = match (adapter, path) {
            (Adapter::Guandan, "/api/create") => {
                Change::Create(if data["solo"] == true { 3 } else { 0 })
            }
            (_, "/api/create") => Change::Create(match data.get("bots") {
                Some(n) => n.as_u64().ok_or_else(invalid)?,
                None => 0,
            }),
            (_, "/api/join") => Change::Join(code),
            (Adapter::Guandan | Adapter::Cards, "/api/start") => Change::Fill(code),
            (Adapter::Guandan | Adapter::Cards, "/api/autoplay") if data["enabled"] == true => {
                Change::Delegate(code)
            }
            (Adapter::Holdem, "/api/command") if data["action"] == "add_bot" => Change::AddBot,
            _ => return Ok(None),
        };
        Ok(Some(change))
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Change {
    Create(u64),
    Join(String),
    Fill(String),
    Delegate(String),
    AddBot,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extension_is_public_without_private_routing_details() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let path = tmp.path().join("catalog.json");
        let game = json!({"id":"board","title":"Board","name":"棋类","port":9100,"min":2,"max":2,"capabilities":["rooms"]});
        std::fs::write(&path, json!([game]).to_string())?;
        let load = || Catalog::load("games.test", None, None, Some(&path));
        let c = load()?;
        assert_eq!(c.public[0]["url"], "https://board.games.test/");
        assert!(c.public[0].get("port").is_none());
        assert_eq!(
            c.room_link("board", "QQQQQQ", None),
            "https://board.games.test/#join=QQQQQQ"
        );
        assert_eq!(
            c.admission("board", "/api/create", &HeaderMap::new(), b"{}")?,
            Some(Change::Create(0))
        );
        for (field, value) in [
            ("id", json!("../invalid")),
            ("port", json!(70000)),
            ("min", json!(3)),
            ("socket", json!("/../invalid")),
            ("adapter", json!("unknown")),
            ("port", json!(0)),
        ] {
            let mut bad = game.clone();
            bad[field] = value;
            std::fs::write(&path, json!([bad]).to_string())?;
            assert!(load().is_err());
        }
        std::fs::write(&path, json!([game, game]).to_string())?;
        assert!(load().is_err());
        Ok(())
    }

    #[test]
    fn adapters_match_authoritative_room_fields() -> Result<()> {
        let c = Catalog::load("games.test", Some(9200), Some(9300), None)?;
        let mut h = HeaderMap::new();
        h.insert("x-room", "OTHER1".parse().unwrap());
        assert_eq!(c.backends["gd"], "http://127.0.0.1:9200");
        assert_eq!(
            c.admission(
                "poker",
                "/api/join",
                &h,
                br#"{"code":"OTHER2","room":"abc123"}"#
            )?,
            Some(Change::Join("ABC123".into()))
        );
        assert_eq!(
            c.admission("gd", "/api/start", &h, br#"{"code":"ABCDEF"}"#)?,
            Some(Change::Fill("ABCDEF".into()))
        );
        assert_eq!(
            c.admission("gd", "/api/create", &h, br#"{"solo":true}"#)?,
            Some(Change::Create(3))
        );
        assert_eq!(
            c.admission(
                "gd",
                "/api/autoplay",
                &h,
                br#"{"code":"ABCDEF","enabled":true}"#
            )?,
            Some(Change::Delegate("ABCDEF".into()))
        );
        assert_eq!(
            c.admission("poker", "/api/command", &h, br#"{"action":"add_bot"}"#)?,
            Some(Change::AddBot)
        );
        assert!(c
            .admission("poker", "/api/create", &h, br#"{"bots":false}"#)
            .is_err());
        Ok(())
    }
}
