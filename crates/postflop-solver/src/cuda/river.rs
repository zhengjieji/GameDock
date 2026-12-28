//! A terminal river can be valued in linear work. For each opponent, list
//! the valid hands in rank order once globally and once per holding card.
//! Precompute half-open intervals for losses, ties and wins. At runtime a
//! forward and reverse scan serves the entire wide range at each action.
use super::{Deck, Device, DevicePtr, Kernel};
use crate::cards::Combo;
use std::collections::HashMap;

const INVALID: u16 = u16::MAX;
type Rank = [u8; 6];
type Row = (Rank, u16);
pub(super) struct Scan {
    pub kernel: Kernel,
    pub board_ids: DevicePtr,
    pub order: DevicePtr,
    pub windows: DevicePtr,
    pub scratch: DevicePtr,
}

fn offsets(rows: &[Row], rank: Rank, base: u16) -> [u16; 4] {
    let low = rows.partition_point(|p| p.0 < rank);
    let high = rows[low..].partition_point(|p| p.0 == rank) + low;
    [
        base,
        base + low as u16,
        base + high as u16,
        base + rows.len() as u16,
    ]
}

fn key(hand: &Combo) -> u64 {
    (1u64 << hand.ids[0]) | (1u64 << hand.ids[1])
}
impl Scan {
    pub fn new(
        device: &mut Device,
        deck: &Deck,
        nodes: &[[u32; 8]],
        max_layer: u32,
    ) -> Result<Self, String> {
        let lens = deck.hands.each_ref().map(Vec::len);
        let width = lens[0] + lens[1];
        let wide = lens[0].max(lens[1]) > 256;
        // Maximum possible two-card combinations after a three-card flop.
        if lens.iter().any(|&n| n > 1176) {
            return Err("River prefix dimension".into());
        }
        let board_ids: Vec<_> = nodes.iter().map(|n| n[1]).collect();
        let mut order = vec![INVALID; 3 * width * deck.representatives.len()];
        let mut windows = vec![[INVALID; 13]; width * deck.representatives.len()];
        for seat in 0..=1 {
            let other = 1 - seat;
            let duplicates: HashMap<_, _> = deck.hands[other]
                .iter()
                .enumerate()
                .map(|(j, h)| (key(h), j as u16))
                .collect();
            let shared: Vec<_> = deck.hands[seat]
                .iter()
                .map(|h| duplicates.get(&key(h)).copied().unwrap_or(INVALID))
                .collect();
            let mut by_card: [Vec<Row>; 52] = std::array::from_fn(|_| Vec::with_capacity(51));
            for (id, &idx) in deck.representatives.iter().enumerate() {
                let board = &deck.boards[idx];
                let base = id * width + seat * lens[0];
                let origin = 3 * (id * width + other * lens[0]);
                let opp = &board.order[other];
                // When the first hero hand is blocked by the public board,
                // its start field stays INVALID. Still record the global
                // opponent length so both scan directions have a valid end.
                windows[base][3] = opp.len() as u16;
                by_card.iter_mut().for_each(Vec::clear);
                for (i, &row) in opp.iter().enumerate() {
                    order[origin + i] = row.1;
                    for card in deck.hands[other][row.1 as usize].ids {
                        by_card[card as usize].push(row);
                    }
                }
                let mut offset = opp.len();
                let mut starts = [0u16; 52];
                for (i, list) in by_card.iter().enumerate() {
                    starts[i] = offset as u16;
                    for &(_, j) in list {
                        order[origin + offset] = j;
                        offset += 1;
                    }
                }
                debug_assert_eq!(offset, 3 * opp.len());
                for &(rank, i) in &board.order[seat] {
                    let i = i as usize;
                    let bounds = &mut windows[base + i];
                    bounds[..4].copy_from_slice(&offsets(opp, rank, 0));
                    for (part, &card) in deck.hands[seat][i].ids.iter().enumerate() {
                        let c = card as usize;
                        let begin = 4 + 4 * part;
                        bounds[begin..begin + 4].copy_from_slice(&offsets(
                            &by_card[c],
                            rank,
                            starts[c],
                        ));
                    }
                    bounds[12] = shared[i];
                }
            }
        }
        let scratch = device.reserve(max_layer as usize * lens[0].max(lens[1]) * 16)?;
        Ok(Self {
            kernel: device.function(if wide {
                c"wide_terminal"
            } else {
                c"ordered_terminal"
            })?,
            board_ids: device.send(&board_ids)?,
            order: device.send(&order)?,
            windows: device.send(&windows)?,
            scratch,
        })
    }
}
