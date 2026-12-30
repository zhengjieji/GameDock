use sha2::{Digest, Sha256};
use std::{fs, path::Path};

// Fingerprint only the client files used by this origin. A rebuild or a
// release in another game must not ask players to refresh their table.
fn web_assets(hash: &mut Sha256, root: &Path, dir: &Path) {
    println!("cargo:rerun-if-changed={}", dir.display());
    let mut files: Vec<_> = fs::read_dir(dir)
        .expect("web assets")
        .map(|entry| entry.expect("client file").path())
        .collect();
    files.sort();
    for path in files {
        if path.is_dir() && !path.is_symlink() {
            web_assets(hash, root, &path);
        } else if matches!(
            path.extension().and_then(|e| e.to_str()),
            Some("html" | "js" | "css" | "svg" | "mjs")
        ) {
            let name = path
                .strip_prefix(root)
                .unwrap()
                .to_string_lossy()
                .replace('\\', "/");
            let content = fs::read_to_string(&path)
                .expect("client text")
                .replace("\r\n", "\n");
            hash.update(name.as_bytes());
            hash.update([0]);
            hash.update(content.as_bytes());
            hash.update([0]);
        }
    }
}

fn main() {
    let mut common = Sha256::new();
    for path in ["web/client.js", "web/header.js", "web/header.css"] {
        println!("cargo:rerun-if-changed={path}");
        common.update(fs::read_to_string(path).unwrap().replace("\r\n", "\n"));
        common.update([0]);
    }
    for (key, path) in [
        ("GD", "../games/guandan/web"),
        ("POKER", "../games/poker/apps/web"),
        ("CARDS", "../games/cards/web"),
    ] {
        let mut hash = common.clone();
        let dir = Path::new(path);
        if dir.exists() {
            web_assets(&mut hash, dir, dir);
        }
        let id = format!("{:x}", hash.finalize());
        println!("cargo:rustc-env=DOCK_{key}_CLIENT={}", &id[..20]);
    }
}
