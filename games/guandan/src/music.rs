//! Optional operator-provided audio. The only HTTP resource is the fixed
//! in-memory track. No path, metadata or bytes enter a room record.
use super::*;
use axum::body::Bytes;
use std::{
    ffi::OsStr,
    fs,
    io::{self, Read},
};

const MAX_BYTES: u64 = 12 * 1024 * 1024;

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

pub(super) fn load(path: Option<&OsStr>) -> io::Result<Option<Bytes>> {
    let Some(path) = path else {
        return Ok(None);
    };
    let path = std::path::Path::new(path);
    let invalid = || {
        io::Error::new(
            io::ErrorKind::InvalidData,
            "GUANDANLAB_REPORT_MUSIC must be a valid .mp3 file up to 12 MiB",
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
    if !origin_ok(&headers) {
        return StatusCode::FORBIDDEN.into_response();
    }
    if let Err(err) = s.peer(&headers) {
        return err.into_response();
    }
    match s.report_music {
        Some(bytes) => (
            [
                ("content-type", "audio/mpeg"),
                ("cross-origin-resource-policy", "same-origin"),
            ],
            bytes,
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
            clients: Default::default(),
            report_music: load(None).unwrap(),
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
        assert!(create(s.clone(), true).await.unwrap().0["state"]
            .get("report_music")
            .is_none());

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
        s.report_music = read().unwrap();
        fs::remove_file(path).unwrap();
        for solo in [false, true] {
            let state = create(s.clone(), solo).await.unwrap().0;
            assert_eq!(state["state"]["report_music"], true);
        }
        s.platform = Some("key".into());
        assert_eq!(
            report(State(s.clone()), HeaderMap::new()).await.status(),
            StatusCode::UNAUTHORIZED
        );
        let mut h = HeaderMap::new();
        h.insert("x-platform-key", "key".parse().unwrap());
        h.insert("x-platform-user", "owner".parse().unwrap());
        let res = report(State(s), h).await;
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(res.headers()[header::CONTENT_TYPE], "audio/mpeg");
        assert_eq!(
            axum::body::to_bytes(res.into_body(), 2048).await.unwrap(),
            data
        );
    }
}
