//! Offline account provisioning and room archive maintenance for standalone PokerLab.
mod accounts;
mod backup;
mod private;

use clap::{Parser, Subcommand};
use std::{io, path::PathBuf, process::ExitCode};

#[derive(Parser)]
#[command(version, about)]
struct Cli {
    #[command(subcommand)]
    command: Command,
    /// Private directory, defaults to ~/.pokerlab-private
    #[arg(long, global = true)]
    dir: Option<PathBuf>,
}

#[derive(Subcommand)]
enum Command {
    /// Manage access keys. Restart the server to apply changes.
    Accounts(accounts::Request),
    /// Create, verify, or restore an encrypted room backup. Stop the server first.
    Backup(backup::Request),
}

fn run(cli: Cli) -> io::Result<()> {
    let root = match cli.dir {
        Some(path) => path,
        None => std::env::home_dir()
            .ok_or_else(|| io::Error::other("No home directory. Supply --dir."))?
            .join(".pokerlab-private"),
    };
    let root = private::outside_app(&root)?;
    match cli.command {
        Command::Accounts(request) => {
            if let Some(saved) = accounts::run(&root, request)? {
                println!("Private account key saved locally to {}", saved.display());
            }
            println!("Restart PokerLab to load account changes.");
        }
        Command::Backup(request) => {
            let count = backup::run(&root, request.action, &request.archive)?;
            println!("PASS {}, {count} state files", request.action.name());
        }
    }
    Ok(())
}

fn main() -> ExitCode {
    match run(Cli::parse()) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("pokerlab-admin: {error}");
            ExitCode::from(2)
        }
    }
}
