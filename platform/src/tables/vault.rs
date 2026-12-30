//! One key per built-in game, separate from the gateway credential. Fail
//! closed on a missing key, damaged snapshot or concurrent service writer.
use crate::{Error, Result};
use chacha20poly1305::{
    aead::{Aead, KeyInit, Payload},
    XChaCha20Poly1305, XNonce,
};
use rand::{rngs::OsRng, RngCore};
use serde::{de::DeserializeOwned, Serialize};
use std::{
    fs::{self, File, OpenOptions},
    io::Write,
    path::Path,
};

pub(super) struct Vault {
    cipher: XChaCha20Poly1305,
    _lock: File,
}

impl Vault {
    pub fn open(path: &Path) -> Result<Self> {
        let lock = OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(false)
            .open(path.with_extension("db.lock"))?;
        fs2::FileExt::try_lock_exclusive(&lock)?;
        let key = path.with_extension("db.key");
        if !key.try_exists()? && !path.try_exists()? {
            let mut flags = OpenOptions::new();
            flags.create_new(true).write(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                flags.mode(0o600);
            }
            let mut file = flags.open(&key)?;
            let mut bytes = [0; 32];
            OsRng.fill_bytes(&mut bytes);
            file.write_all(&bytes)?;
            file.sync_all()?;
        }
        let cipher =
            XChaCha20Poly1305::new_from_slice(&fs::read(key)?).map_err(|_| Error::internal())?;
        Ok(Self {
            cipher,
            _lock: lock,
        })
    }
    pub fn seal(&self, id: &str, value: &impl Serialize) -> Result<Vec<u8>> {
        let mut nonce = [0; 24];
        OsRng.fill_bytes(&mut nonce);
        let mut out = nonce.to_vec();
        let data = serde_json::to_vec(value)?;
        out.extend(
            self.cipher
                .encrypt(
                    XNonce::from_slice(&nonce),
                    Payload {
                        msg: &data,
                        aad: id.as_bytes(),
                    },
                )
                .map_err(|_| Error::internal())?,
        );
        Ok(out)
    }
    pub fn read<T: DeserializeOwned>(&self, id: &str, data: &[u8]) -> Result<T> {
        let (nonce, body) = data.split_at_checked(24).ok_or_else(Error::internal)?;
        let plain = self
            .cipher
            .decrypt(
                XNonce::from_slice(nonce),
                Payload {
                    msg: body,
                    aad: id.as_bytes(),
                },
            )
            .map_err(|_| Error::internal())?;
        Ok(serde_json::from_slice(&plain)?)
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn keys_survive_restart_and_blobs_are_bound_to_the_row() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let db = dir.path().join("ddz.db");
        let vault = Vault::open(&db)?;
        assert!(Vault::open(&db).is_err());
        let secret = "layout:private-hand";
        let mut data = vault.seal("deal-1", &secret)?;
        assert!(!data.windows(secret.len()).any(|b| b == secret.as_bytes()));
        drop(vault);
        let next = Vault::open(&db)?;
        assert_eq!(next.read::<String>("deal-1", &data)?, secret);
        assert!(next.read::<String>("deal-2", &data).is_err());
        data[25] ^= 1;
        assert!(next.read::<String>("deal-1", &data).is_err());
        Ok(())
    }
}
