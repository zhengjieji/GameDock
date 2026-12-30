mod api;
mod auth;
mod backup;
mod catalog;
mod gateway;
mod history;
mod operations;
mod proxy;
mod tables;

use axum::{
    response::{IntoResponse, Response},
    Json, Router,
};
use clap::{Parser, Subcommand};
use gateway::Hub;
use serde_json::{json, Value};
use std::{fs, path::PathBuf};

type Result<T> = std::result::Result<T, Error>;

#[derive(Debug)]
pub struct Error {
    pub status: u16,
    pub data: Value,
}
impl Error {
    pub fn new(status: u16, msg: impl Into<String>) -> Self {
        Self {
            status,
            data: json!({"error":msg.into(),"code":"invalid"}),
        }
    }
    pub fn code(mut self, code: &str) -> Self {
        self.data["code"] = json!(code);
        self
    }
    pub fn extra(mut self, key: &str, value: Value) -> Self {
        self.data[key] = value;
        self
    }
    fn internal() -> Self {
        Self::new(500, "服务暂时不可用")
    }
    fn expired() -> Self {
        Self::new(401, "请重新登录").code("expired")
    }
    fn forbidden() -> Self {
        Self::new(403, "当前账号无权执行此操作")
    }
}
impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.data["error"].as_str().unwrap_or("GameDock error"))
    }
}
impl std::error::Error for Error {}
impl IntoResponse for Error {
    fn into_response(self) -> Response {
        (
            axum::http::StatusCode::from_u16(self.status)
                .unwrap_or(axum::http::StatusCode::INTERNAL_SERVER_ERROR),
            Json(self.data),
        )
            .into_response()
    }
}
impl From<rusqlite::Error> for Error {
    fn from(err: rusqlite::Error) -> Self {
        eprintln!("GameDock database error: {:?}", err.sqlite_error_code());
        Self::internal()
    }
}
impl From<std::io::Error> for Error {
    fn from(err: std::io::Error) -> Self {
        eprintln!("GameDock I/O error: {:?}", err.kind());
        Self::internal()
    }
}
impl From<serde_json::Error> for Error {
    fn from(_: serde_json::Error) -> Self {
        Self::new(400, "请检查填写的内容")
    }
}
impl From<reqwest::Error> for Error {
    fn from(_: reqwest::Error) -> Self {
        Self::new(503, "与游戏的连接已中断，请稍后再试")
    }
}

#[derive(Parser)]
#[command(version, about, subcommand_negates_reqs = true)]
struct Args {
    #[command(subcommand)]
    command: Option<Command>,
    #[arg(long, required = true)]
    private: Option<PathBuf>,
    #[arg(long, required = true)]
    domain: Option<String>,
    #[arg(long, default_value_t = 8894)]
    port: u16,
    #[arg(long)]
    poker: Option<u16>,
    #[arg(long)]
    gd: Option<u16>,
    #[arg(long)]
    catalog: Option<PathBuf>,
    #[arg(long)]
    import_players: Option<PathBuf>,
}
#[derive(Subcommand)]
enum Command {
    /// Create the first owner and a private service key
    Init {
        #[arg(long)]
        private: PathBuf,
    },
    /// Save an online SQLite snapshot to a new file
    Backup {
        source: PathBuf,
        destination: PathBuf,
    },
    /// Snapshot an encrypted Dou Dizhu or Chinese Poker store without its key
    BackupTable {
        source: PathBuf,
        destination: PathBuf,
    },
    /// Restore a snapshot to a new file and retire old login sessions
    Restore {
        source: PathBuf,
        destination: PathBuf,
    },
}
fn admin(command: Command) -> Result<()> {
    match command {
        Command::Init { private } => {
            let pass = rpassword::prompt_password("Owner password (10–128 characters): ")?;
            if pass != rpassword::prompt_password("Confirm password: ")? {
                return Err(Error::new(400, "Passwords do not match."));
            }
            auth::init_owner(&private, &pass)?;
            println!("Owner created. Configure the games with the same private gateway.key.");
        }
        Command::Backup {
            source,
            destination,
        } => backup::snapshot(&source, &destination, false)?,
        Command::BackupTable {
            source,
            destination,
        } => backup::table(&source, &destination)?,
        Command::Restore {
            source,
            destination,
        } => backup::snapshot(&source, &destination, true)?,
    }
    Ok(())
}
#[tokio::main]
async fn main() -> std::result::Result<(), Box<dyn std::error::Error>> {
    let args = Args::parse();
    if let Some(command) = args.command {
        return Ok(admin(command)?);
    }
    let private = args.private.ok_or("Missing --private")?;
    let domain = args.domain.ok_or("Missing --domain")?;
    let secret = fs::read_to_string(private.join("gateway.key"))?
        .trim()
        .to_owned();
    if secret.len() != 64
        || !secret
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
    {
        return Err("Invalid gateway.key".into());
    }
    let mut catalog =
        catalog::Catalog::load(&domain, args.gd, args.poker, args.catalog.as_deref())?;
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", args.port)).await?;
    let store = auth::Store::open(&private.join("accounts.db"))?;
    if let Some(players) = args.import_players {
        store.bootstrap(&players)?;
    }
    if !store.has_owner()? {
        return Err("Initialize an owner before starting GameDock".into());
    }
    tables::mount(&mut catalog, &private, &secret).await?;
    let hub = Hub::new(store, catalog, domain, secret)?;
    hub.start_tasks();
    let app = Router::new().fallback(gateway::handle).with_state(hub);
    println!("GameDock listening on {}", listener.local_addr()?);
    axum::serve(listener, app).await?;
    Ok(())
}
