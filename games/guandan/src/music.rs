//! Optional operator-provided audio. Rooms only store availability flags.
//! Both tracks are loaded once and served from fixed, same-origin paths.
use super::*;
use axum::body::Bytes;
use std::{
    ffi::OsStr,
    fs,
    io::{self, Read},
};

const MAX_BYTES: u64 = 12 * 1024 * 1024;

#[derive(Clone, Default)]
pub(super) struct Tracks {
    pub report: Option<Bytes>,
    pub table: Option<Bytes>,
}
impl Tracks {
    pub fn from_env() -> io::Result<Self> {
        let track = |var: &str| {
            load(std::env::var_os(var).as_deref())
                .map_err(|e| io::Error::new(e.kind(), format!("{var}: {e}")))
        };
        Ok(Self {
            report: track("GUANDANLAB_REPORT_MUSIC")?,
            table: track("GUANDANLAB_TABLE_MUSIC")?,
        })
    }
}

// Length of an MPEG-1/2/2.5 Layer III frame, including the padding byte.
// Check consecutive frames after any ID3 tag before exposing a file as audio.
// Decoding is left to the browser.
fn frame_len(data: &[u8]) -> Option<usize> {
    let &[0xff, flags, rate, ..] = data else {
        return None;
    };
    if flags & 0xe6 != 0xe2 {
        return None;
    }
    let version = (flags >> 3) & 3;
    let hz = [44100, 48000, 32000].get(((rate >> 2) & 3) as usize)?
        / match version {
            3 => 1,
            2 => 2,
            0 => 4,
            _ => return None,
        };
    let (scale, kbps) = if version == 3 {
        (
            144000,
            [
                0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320,
            ],
        )
    } else {
        (
            72000,
            [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
        )
    };
    let bitrate = kbps.get((rate >> 4) as usize)?;
    let length = scale * bitrate / hz + ((rate >> 1) & 1) as usize;
    (length >= 4 && length <= data.len()).then_some(length)
}

fn mp3(mut data: &[u8]) -> bool {
    if data.starts_with(b"ID3") {
        let Some(tag) = data.get(..10) else {
            return false;
        };
        if !(2..=4).contains(&tag[3]) || tag[6..].iter().any(|b| *b >= 128) {
            return false;
        }
        let size = tag[6..].iter().fold(0usize, |n, &b| n * 128 + b as usize);
        let footer = if tag[3] == 4 && tag[5] & 0x10 != 0 {
            10
        } else {
            0
        };
        let Some(frames) = data.get(10 + size + footer..) else {
            return false;
        };
        data = frames;
    }
    frame_len(data)
        .and_then(|len| frame_len(&data[len..]))
        .is_some()
}

fn load(path: Option<&OsStr>) -> io::Result<Option<Bytes>> {
    let Some(path) = path else {
        return Ok(None);
    };
    let path = std::path::Path::new(path);
    let invalid = || {
        io::Error::new(
            io::ErrorKind::InvalidData,
            "Expected a valid .mp3 file up to 12 MiB",
        )
    };
    if !path
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("mp3"))
    {
        return Err(invalid());
    }
    let info = fs::metadata(path)?;
    if !info.is_file() || info.len() > MAX_BYTES {
        return Err(invalid());
    }
    let mut data = Vec::with_capacity(info.len() as usize + 1);
    fs::File::open(path)?
        .take(MAX_BYTES + 1)
        .read_to_end(&mut data)?;
    if data.len() as u64 > MAX_BYTES || !mp3(&data) {
        return Err(invalid());
    }
    Ok(Some(data.into()))
}

pub(super) async fn report(State(s): State<Server>, headers: HeaderMap) -> Response {
    serve(&s, &headers, s.music.report.as_ref())
}
pub(super) async fn table(State(s): State<Server>, headers: HeaderMap) -> Response {
    serve(&s, &headers, s.music.table.as_ref())
}
fn serve(s: &Server, headers: &HeaderMap, track: Option<&Bytes>) -> Response {
    if !origin_ok(headers) {
        return StatusCode::FORBIDDEN.into_response();
    }
    if let Err(err) = s.peer(headers) {
        return err.into_response();
    }
    match track {
        Some(bytes) => (
            [
                ("content-type", "audio/mpeg"),
                ("cross-origin-resource-policy", "same-origin"),
            ],
            bytes.clone(),
        )
            .into_response(),
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn local_track_is_optional_validated_once_and_served_only_to_authorized_clients() {
        let mut s = Server {
            store: None,
            clients: Default::default(),
            music: Default::default(),
            rooms: Default::default(),
            workers: Arc::new(Semaphore::new(1)),
            platform: None,
            outbox: None,
        };
        let create = |server: Server, solo: bool| {
            api(
                State(server),
                Path("create".into()),
                HeaderMap::new(),
                Json(Command {
                    solo,
                    level: 2,
                    ..Default::default()
                }),
            )
        };
        assert_eq!(
            report(State(s.clone()), HeaderMap::new()).await.status(),
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            table(State(s.clone()), HeaderMap::new()).await.status(),
            StatusCode::NOT_FOUND
        );
        let original = create(s.clone(), true).await.unwrap().0;
        assert!(original["state"].get("report_music").is_none());
        assert!(original["state"].get("table_music").is_none());
        assert!(load(None).unwrap().is_none());

        let path = std::env::temp_dir().join(format!("gd-report-{}.MP3", secret()));
        let read = || load(Some(path.as_os_str()));
        assert!(read().is_err());
        fs::File::create_new(&path)
            .unwrap()
            .set_len(MAX_BYTES + 1)
            .unwrap();
        assert!(read().is_err());
        fs::write(&path, b"ID3").unwrap();
        assert!(read().is_err());
        // Synthetic frame headers and zeroed payload only.
        let mut data = vec![0; 10 + 417 + 418];
        data[..4].copy_from_slice(b"ID3\x04");
        data[10..14].copy_from_slice(&[0xff, 0xfb, 0x90, 0]);
        data[427..431].copy_from_slice(&[0xff, 0xfb, 0x92, 0]);
        assert!(!mp3(&data[..data.len() - 1]));
        assert!(mp3(&data[10..]));
        fs::write(&path, &data).unwrap();
        s.music.report = read().unwrap();
        let report_only = create(s.clone(), false).await.unwrap().0;
        assert_eq!(report_only["state"]["report_music"], true);
        assert!(report_only["state"].get("table_music").is_none());
        assert_eq!(
            table(State(s.clone()), HeaderMap::new()).await.status(),
            StatusCode::NOT_FOUND
        );
        fs::write(&path, &data[10..]).unwrap();
        s.music.table = read().unwrap();
        fs::remove_file(path).unwrap();
        let mut only_table = s.clone();
        only_table.music.report = None;
        assert_eq!(
            report(State(only_table.clone()), HeaderMap::new())
                .await
                .status(),
            StatusCode::NOT_FOUND
        );
        let table_only = create(only_table, true).await.unwrap().0;
        assert_eq!(table_only["state"]["table_music"], true);
        assert!(table_only["state"].get("report_music").is_none());
        for solo in [false, true] {
            let state = create(s.clone(), solo).await.unwrap().0;
            assert_eq!(state["state"]["report_music"], true);
            assert_eq!(state["state"]["table_music"], true);
        }
        s.platform = Some("key".into());
        assert_eq!(
            report(State(s.clone()), HeaderMap::new()).await.status(),
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(
            table(State(s.clone()), HeaderMap::new()).await.status(),
            StatusCode::UNAUTHORIZED
        );
        let mut h = HeaderMap::new();
        h.insert("x-platform-key", "key".parse().unwrap());
        h.insert("x-platform-user", "owner".parse().unwrap());
        for (res, expected) in [
            (report(State(s.clone()), h.clone()).await, &data[..]),
            (table(State(s), h).await, &data[10..]),
        ] {
            assert_eq!(res.status(), StatusCode::OK);
            assert_eq!(res.headers()[header::CONTENT_TYPE], "audio/mpeg");
            assert_eq!(
                axum::body::to_bytes(res.into_body(), 2048).await.unwrap(),
                expected
            );
        }
    }
}
