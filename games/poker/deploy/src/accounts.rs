use crate::private::{self, require};
use clap::{Args, ValueEnum};
use rand::{rngs::OsRng, RngCore};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    fs,
    io::{self, Write},
    path::{Path, PathBuf},
};

#[derive(Args)]
pub struct Request {
    action: Action,
    username: String,
    #[arg(long)]
    role: Option<Role>,
}

#[derive(Clone, Copy, ValueEnum, PartialEq)]
enum Action {
    Add,
    Rotate,
    Role,
    Remove,
}

#[derive(Clone, Copy, ValueEnum, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum Role {
    Member,
    Player,
    Analyst,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Account {
    username: String,
    role: Role,
    key_hash: String,
}

fn valid_name(s: &str) -> bool {
    (1..=48).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
}

fn registry(path: &Path) -> io::Result<Vec<Account>> {
    if !private::exists(path)? {
        return Ok(Vec::new());
    }
    let list: Vec<Account> = serde_json::from_slice(&private::read(path, 1024 * 1024)?)
        .map_err(|_| io::Error::other("Invalid account registry"))?;
    let mut users = HashSet::new();
    let mut keys = HashSet::new();
    for row in &list {
        require(
            valid_name(&row.username)
                && users.insert(&row.username)
                && row.key_hash.len() == 64
                && row.key_hash.bytes().all(|b| b.is_ascii_hexdigit())
                && keys.insert(row.key_hash.to_ascii_lowercase()),
            "Invalid account registry",
        )?;
    }
    Ok(list)
}

fn random_hex<const N: usize>() -> io::Result<String> {
    let mut data = [0u8; N];
    OsRng
        .try_fill_bytes(&mut data)
        .map_err(|_| io::Error::other("Randomness unavailable"))?;
    Ok(hex::encode(data))
}

fn put(path: &Path, text: &str, replace: bool) -> io::Result<()> {
    let dir = path
        .parent()
        .ok_or_else(|| io::Error::other("Invalid destination"))?;
    let mut temp = tempfile::NamedTempFile::new_in(dir)?;
    writeln!(temp, "{text}")?;
    temp.as_file().sync_all()?;
    if replace {
        temp.persist(path)?;
    } else {
        temp.persist_noclobber(path)?;
    }
    private::sync_dir(dir)
}

struct Update(PathBuf);
impl Drop for Update {
    fn drop(&mut self) {
        let _ = fs::remove_dir(&self.0);
    }
}

pub fn run(root: &Path, request: Request) -> io::Result<Option<PathBuf>> {
    let Request {
        action,
        username,
        role,
    } = request;
    require(
        valid_name(&username),
        "Use 1–48 ASCII letters, digits, underscores or hyphens",
    )?;
    require(action != Action::Role || role.is_some(), "Specify --role")?;
    require(
        matches!(action, Action::Role | Action::Add) || role.is_none(),
        "Use the role action to change a role",
    )?;
    let server = root.join("server");
    let admin = root.join("admin");
    let state = root.join("state");
    for dir in [root, &admin, &server, &state] {
        private::mkdir(dir, false)?;
    }
    let lock = root.join(".updating");
    private::mkdir(&lock, true)?;
    let _lock = Update(lock);
    let path = server.join("accounts.json");
    let mut list = registry(&path)?;
    let current = list.iter().position(|a| a.username == username);
    let index = if action == Action::Add {
        require(
            current.is_none() && list.len() < 1024,
            "Account already exists or account limit reached",
        )?;
        list.push(Account {
            username: username.clone(),
            role: role.unwrap_or(Role::Member),
            key_hash: String::new(),
        });
        list.len() - 1
    } else {
        current.ok_or_else(|| io::Error::other("Unknown username"))?
    };

    let state_key = server.join("state.key");
    if !private::exists(&state_key)? {
        let missing = "Missing state.key. Restore it from your secure backup";
        require(!private::exists(&path)?, missing)?;
        for entry in fs::read_dir(&state)? {
            require(
                !entry?.file_name().to_string_lossy().contains(".rr1"),
                missing,
            )?;
        }
        put(&state_key, &random_hex::<32>()?, false)?;
    } else {
        private::state_key(&state_key)?;
    }
    let mut saved = None;
    match action {
        Action::Remove => {
            list.remove(index);
        }
        Action::Role => {
            list[index].role = role.ok_or_else(|| io::Error::other("Specify --role"))?
        }
        Action::Add | Action::Rotate => {
            let key = random_hex::<32>()?;
            list[index].key_hash = hex::encode(Sha256::digest(key.as_bytes()));
            let location = admin.join(format!("{}-{}.key", username, random_hex::<8>()?));
            put(&location, &key, false)?;
            saved = Some(location);
        }
    }
    put(&path, &serde_json::to_string_pretty(&list)?, true)?;
    Ok(saved)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(action: Action) -> Request {
        Request {
            action,
            username: "alice".into(),
            role: None,
        }
    }

    #[test]
    fn rotation_issues_a_fresh_key_and_keeps_the_room_key() -> io::Result<()> {
        let tmp = tempfile::tempdir()?;
        let root = tmp.path().join("private");
        let path = run(&root, request(Action::Add))?.unwrap();
        let server = root.join("server");
        let room_key = private::state_key(&server.join("state.key"))?;
        let registry_path = server.join("accounts.json");
        let login = fs::read_to_string(&path)?;
        assert!(!fs::read_to_string(&registry_path)?.contains(login.trim()));
        assert_eq!(
            registry(&registry_path)?[0].key_hash,
            hex::encode(Sha256::digest(login.trim().as_bytes()))
        );
        assert!(run(&root, request(Action::Add)).is_err());
        let next = run(&root, request(Action::Rotate))?.unwrap();
        assert_ne!(next, path);
        assert_ne!(fs::read_to_string(next)?, login);
        let mut change = request(Action::Role);
        change.role = Some(Role::Player);
        run(&root, change)?;
        assert!(matches!(registry(&registry_path)?[0].role, Role::Player));
        run(&root, request(Action::Remove))?;
        assert!(registry(&registry_path)?.is_empty());
        assert_eq!(private::state_key(&server.join("state.key"))?, room_key);
        Ok(())
    }

    #[test]
    fn existing_snapshots_require_original_state_key() -> io::Result<()> {
        let tmp = tempfile::tempdir()?;
        let root = tmp.path().join("private");
        private::mkdir(&root.join("state"), false)?;
        fs::write(root.join("state/ABCDEFG.rr1.pending"), b"saved")?;
        let e = run(&root, request(Action::Add)).unwrap_err();
        assert!(e.to_string().contains("Missing state.key"));
        assert!(!root.join("server/state.key").exists());
        assert!(!root.join(".updating").exists());
        Ok(())
    }
}
