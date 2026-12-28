//! Offline reproduction of the six-handed button / blind line and four
//! related presets. With one preset name, emit a complete JSON response.
use serde_json::{json, Value};
use strategy_engine::study;

struct Preset {
    name: &'static str,
    players: usize,
    line: &'static str,
}

const EXAMPLES: [Preset; 5] = [
    Preset {
        name: "hu",
        players: 2,
        line: "5 C",
    },
    Preset {
        name: "btn",
        players: 6,
        line: "F F F 5 F C",
    },
    Preset {
        name: "btn3",
        players: 6,
        line: "F F F 5 F 12 C",
    },
    Preset {
        name: "hj",
        players: 9,
        line: "F F F F 5 F C F F",
    },
    Preset {
        name: "hj3",
        players: 9,
        line: "F F F F 5 F 13 F F C",
    },
];

impl Preset {
    fn derive(&self, board: &[String]) -> Result<Value, String> {
        let history:Vec<_>=self.line.split_whitespace().map(|s| match s {
            "C"=>json!({"action":"call"}),
            "F"=>json!({"action":"fold"}),
            total=>json!({"action":"raise_to","to":total.parse::<u64>().expect("internal preset target")})
        }).collect();
        let input = json!({"players":self.players,"sb":1,"bb":2,"buy_in":200,"board":board,"history":history});
        study("book_ranges", &input)
    }
}

fn main() -> Result<(), String> {
    let mut args = std::env::args().skip(1);
    let name = args.next();
    let mut board: Vec<_> = args.collect();
    if board.is_empty() {
        board = ["Js", "8h", "4c"].map(String::from).to_vec();
    }
    if let Some(id) = name {
        let preset = EXAMPLES
            .iter()
            .find(|item| item.name == id)
            .ok_or("Usage: book_ranges [hu|btn|btn3|hj|hj3 [Js 8h 4c]]")?;
        println!("{}", preset.derive(&board)?);
    } else {
        println!("Flop {}  |  blinds 1/2  |  buy-in 200", board.join(" "));
        println!("preset\tplayers\tOOP seat/hands\tIP seat/hands\tpot\tstack");
        for preset in &EXAMPLES {
            let r = preset.derive(&board)?;
            println!(
                "{}\t{}\t{}/{}\t\t{}/{}\t\t{}\t{}",
                preset.name,
                preset.players,
                r["oop_seat"],
                r["oop"].as_array().unwrap().len(),
                r["ip_seat"],
                r["ip"].as_array().unwrap().len(),
                r["pot"],
                r["stack"]
            );
        }
    }
    Ok(())
}
