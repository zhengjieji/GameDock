//! All secret and state files live outside the application tree.
use std::{
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    path::{Component, Path, PathBuf},
};

pub fn require(ok: bool, message: &'static str) -> io::Result<()> {
    if ok {
        Ok(())
    } else {
        Err(io::Error::other(message))
    }
}

fn regular(info: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if info.file_attributes() & 0x400 != 0 {
            return false;
        }
    }
    !info.file_type().is_symlink()
}

pub fn exists(path: &Path) -> io::Result<bool> {
    match path.symlink_metadata() {
        Ok(info) => {
            require(regular(&info), "Links and reparse points are not supported")?;
            Ok(true)
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e),
    }
}

// Resolve the deepest existing ancestor before creating anything. Missing
// components must not conceal a path back into the application.
pub fn outside_app(path: &Path) -> io::Result<PathBuf> {
    let absolute = std::path::absolute(path)?;
    let mut base = absolute.as_path();
    while !exists(base)? {
        base = base
            .parent()
            .ok_or_else(|| io::Error::other("Invalid destination"))?;
    }
    let suffix = absolute.strip_prefix(base).map_err(io::Error::other)?;
    require(
        suffix
            .components()
            .all(|c| matches!(c, Component::Normal(_))),
        "Invalid destination",
    )?;
    let resolved = base.canonicalize()?.join(suffix);
    for candidate in [
        PathBuf::from(env!("CARGO_MANIFEST_DIR")),
        std::env::current_exe()?,
    ] {
        let Ok(app) = candidate.canonicalize() else {
            continue;
        };
        for dir in app.ancestors().skip(1) {
            if dir.join("deploy").is_dir()
                && (dir.join("Cargo.toml").is_file() || dir.join("LICENSE").is_file())
            {
                require(
                    !resolved.starts_with(dir),
                    "Keep private files and backups outside the application tree",
                )?;
                break;
            }
        }
    }
    Ok(resolved)
}

pub fn check(path: &Path, dir: bool) -> io::Result<u64> {
    let info = path.symlink_metadata()?;
    require(
        regular(&info) && if dir { info.is_dir() } else { info.is_file() },
        "Expected a regular file or directory",
    )?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        require(
            info.uid() == rustix::process::getuid().as_raw() && (info.mode() & 0o077) == 0,
            "Require owner-only access to private directories and files",
        )?;
    }
    Ok(info.len())
}

pub fn mkdir(path: &Path, exclusive: bool) -> io::Result<()> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(!exclusive);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(path)?;
    check(path, true)?;
    Ok(())
}

pub fn sync_dir(path: &Path) -> io::Result<()> {
    #[cfg(unix)]
    File::open(path)?.sync_all()?;
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}

pub fn write_new(path: &Path, data: &[u8]) -> io::Result<()> {
    let mut options = OpenOptions::new();
    options.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut f = options.open(path)?;
    f.write_all(data)?;
    f.sync_all()
}

pub fn read(path: &Path, max: u64) -> io::Result<Vec<u8>> {
    require(check(path, false)? <= max, "Oversized file")?;
    let mut data = Vec::new();
    File::open(path)?.take(max + 1).read_to_end(&mut data)?;
    require(data.len() as u64 <= max, "File changed during read")?;
    Ok(data)
}

pub fn state_key(path: &Path) -> io::Result<[u8; 32]> {
    let bytes = read(path, 128)?;
    let raw = bytes.trim_ascii();
    let mut key = [0u8; 32];
    require(
        hex::decode_to_slice(raw, &mut key).is_ok() && key != [0; 32],
        "Invalid state key",
    )?;
    Ok(key)
}
