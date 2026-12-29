//! Bit-preserving RRCP v2: node-local runs and a bounded shared value table.
//! A dictionary collision only evicts a previous value. The encoder checks all
//! 64 bits before emitting a reference, including the sign bit of zero.
use super::{Cell, Node, Result, INVALID};

const DICT: usize = 8192;
const RECENT: usize = 64;
const SLOTS: usize = DICT + RECENT;
const MASK: usize = SLOTS / 64;

pub(super) struct Columns {
    dictionary: Vec<u64>,
    recent: [u64; RECENT],
    row: Vec<Cell>,
    // Only used when indexing. One reusable bitmap followed by both
    // dictionaries as they were at the beginning of the selected subtree.
    tracing: Vec<u64>,
}

fn key(word: u64) -> usize {
    (word.wrapping_mul(0x9e37_79b9_7f4a_7c15) >> 51) as usize
}
fn take<'a>(data: &mut &'a [u8], count: usize) -> Result<&'a [u8]> {
    let (head, tail) = data.split_at_checked(count).ok_or(INVALID)?;
    *data = tail;
    Ok(head)
}

impl Columns {
    pub fn new() -> Self {
        Self {
            dictionary: vec![0; DICT],
            recent: [0; RECENT],
            row: vec![],
            tracing: vec![],
        }
    }

    pub(super) fn begin_branch(&mut self) -> Option<()> {
        let t = &mut self.tracing;
        t.clear();
        t.try_reserve_exact(MASK + SLOTS).ok()?;
        t.resize(MASK, 0);
        t.extend_from_slice(&self.dictionary);
        t.extend_from_slice(&self.recent);
        Some(())
    }

    // The two tables are only written on literal tokens. A reference that
    // depends on an earlier subtree must still see the original slot value.
    // If a slot was overwritten and then reverted, keeping it is harmless.
    // In particular the hot literal path does no additional bookkeeping.
    #[inline]
    fn reference(&mut self, slot: usize, value: u64) {
        if self.tracing.get(MASK + slot) == Some(&value) {
            self.tracing[slot / 64] |= 1u64 << (slot % 64);
        }
    }

    pub(super) fn finish_branch(&mut self, budget: usize) -> Option<Vec<u64>> {
        let (bits, before) = self.tracing.split_at(MASK);
        let entries = bits.iter().map(|v| v.count_ones() as usize).sum::<usize>();
        let mut seed = Vec::new();
        if entries > 0 {
            if (entries + MASK) * size_of::<u64>() > budget {
                return None;
            }
            seed.try_reserve_exact(entries + MASK).ok()?;
            seed.extend_from_slice(bits);
            for (i, &mask) in bits.iter().enumerate() {
                let mut set = mask;
                while set != 0 {
                    seed.push(before[64 * i + set.trailing_zeros() as usize]);
                    set &= set - 1;
                }
            }
        }
        self.tracing.clear();
        Some(seed)
    }

    pub(super) fn stop_tracing(&mut self) {
        self.tracing.clear();
    }

    // Disk-backed views must validate the bitmap before using seeded().
    pub(super) fn valid_seed(seed: &[u64]) -> bool {
        seed.is_empty()
            || seed.split_at_checked(MASK).is_some_and(|(bits, words)| {
                !words.is_empty()
                    && words.len() == bits.iter().map(|b| b.count_ones() as usize).sum::<usize>()
                    && words.iter().all(|word| f64::from_bits(*word).is_finite())
            })
    }

    pub(super) fn seeded(seed: &[u64]) -> Self {
        let mut columns = Self::new();
        if !seed.is_empty() {
            // A caller importing seeds checks the word count and masks first.
            let (bits, words) = seed.split_at(MASK);
            let mut pos = 0;
            for (i, &mask) in bits.iter().enumerate() {
                let mut set = mask;
                while set != 0 {
                    let slot = 64 * i + set.trailing_zeros() as usize;
                    if slot < DICT {
                        columns.dictionary[slot] = words[pos];
                    } else {
                        columns.recent[slot - DICT] = words[pos];
                    }
                    pos += 1;
                    set &= set - 1;
                }
            }
            debug_assert_eq!(pos, words.len());
        }
        columns
    }

    fn remember(&mut self, word: u64) {
        let index = key(word);
        self.recent[index & 63] = word;
        self.dictionary[index] = word;
    }

    pub fn encode(&mut self, node: &Node, out: &mut Vec<u8>) {
        // DFS ordinal and the range's private-hand count are implicit.
        out.extend((node.board as u16).to_le_bytes());
        out.push(((node.actor as u8) << 7) | node.actions.len() as u8);
        self.write_column(&node.cells, out, |c| c.regret.to_bits());
        self.write_column(&node.cells, out, |c| c.sum.to_bits());
    }

    fn write_column(&mut self, cells: &[Cell], out: &mut Vec<u8>, value: impl Fn(&Cell) -> u64) {
        let mut last = 0u64;
        let mut index = 0;
        while index < cells.len() {
            let word = value(&cells[index]);
            if word == 0 || word == last {
                let mut n = 1;
                while n < 64 && index + n < cells.len() && value(&cells[index + n]) == word {
                    n += 1
                }
                out.push((if word == 0 { 0 } else { 64 }) + (n - 1) as u8);
                index += n;
            } else {
                let slot = key(word);
                if self.recent[slot & 63] == word {
                    self.reference(DICT + (slot & 63), word);
                    out.push(0xc0 | (slot as u8 & 63));
                } else if self.dictionary[slot] == word {
                    self.reference(slot, word);
                    out.extend([0x80 | (slot >> 8) as u8, slot as u8]);
                } else {
                    // Raw binary64 often ends with zero bytes. Similar values
                    // can instead share high bytes with the previous entry.
                    let diff = word ^ last;
                    let high = (diff.leading_zeros() / 8) as usize;
                    let low = (word.trailing_zeros() / 8) as usize;
                    if low > high {
                        out.push(0xa8 + (7 - low) as u8);
                        out.extend(&word.to_le_bytes()[low..]);
                    } else {
                        out.push(0xa0 + (7 - high) as u8);
                        out.extend(&diff.to_le_bytes()[..8 - high]);
                    }
                    self.remember(word);
                }
                index += 1;
            }
            last = word;
        }
    }

    // The caller validates range length, actions, cumulative cell budget and
    // node metadata before reading. Allocate at most one complete node here.
    pub fn decode(&mut self, data: &mut &[u8], count: usize) -> Result<&[Cell]> {
        self.row.resize(count, Cell::default());
        for average in [false, true] {
            let mut last = 0u64;
            let mut pos = 0usize;
            while pos < count {
                let tag = take(data, 1)?[0];
                let mut n = 1;
                let word = match tag {
                    0..=127 => {
                        n = 1 + (tag & 63) as usize;
                        if tag < 64 {
                            0
                        } else if last != 0 {
                            last
                        } else {
                            return Err(INVALID.into());
                        }
                    }
                    128..=159 => {
                        let index = ((tag as usize & 31) << 8) | take(data, 1)?[0] as usize;
                        let value = self.dictionary[index];
                        self.reference(index, value);
                        value
                    }
                    160..=175 => {
                        let size = (tag as usize & 7) + 1;
                        let mut block = [0; 8];
                        block[..size].copy_from_slice(take(data, size)?);
                        let raw = u64::from_le_bytes(block);
                        let value = if tag < 168 {
                            raw ^ last
                        } else {
                            raw << (8 * (8 - size))
                        };
                        self.remember(value);
                        value
                    }
                    192..=255 => {
                        let index = tag as usize & 63;
                        let value = self.recent[index];
                        self.reference(DICT + index, value);
                        value
                    }
                    _ => return Err(INVALID.into()),
                };
                let number = f64::from_bits(word);
                if (tag >= 128 && word == 0) || !number.is_finite() || pos + n > count {
                    return Err(INVALID.into());
                }
                for cell in &mut self.row[pos..pos + n] {
                    if average {
                        cell.sum = number
                    } else {
                        cell.regret = number
                    }
                }
                last = word;
                pos += n;
            }
        }
        Ok(&self.row)
    }
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn branch_seed_restores_old_recent_and_collision_slots_by_bit_pattern() {
        let mut writer = Columns::new();
        let x = 0.25f64.to_bits();
        let y = (1u64..)
            .map(|i| x + i)
            .find(|&word| key(word) != key(x) && key(word) & 63 == key(x) & 63)
            .unwrap();
        let cells = [
            Cell {
                regret: f64::from_bits(x),
                sum: -0.0,
            },
            Cell {
                regret: f64::from_bits(y),
                sum: 1.0,
            },
        ];
        writer.remember(x);
        writer.remember(y);
        let mut encoded = vec![];
        writer.begin_branch().unwrap();
        writer.write_column(&cells, &mut encoded, |c| c.regret.to_bits());
        writer.write_column(&cells, &mut encoded, |c| c.sum.to_bits());
        assert!((128..=159).contains(&encoded[0]));
        assert!(encoded[2] >= 192);
        let seed = writer.finish_branch(1 << 20).unwrap();
        assert_eq!(seed.len(), MASK + 2);
        let mut decoder = Columns::seeded(&seed);
        decoder.begin_branch().unwrap();
        let mut bytes = &encoded[..];
        let recovered = decoder.decode(&mut bytes, 2).unwrap();
        for (a, b) in cells.iter().zip(recovered) {
            assert_eq!(a.regret.to_bits(), b.regret.to_bits());
            assert_eq!(a.sum.to_bits(), b.sum.to_bits());
        }
        assert!(bytes.is_empty());
        assert_eq!(decoder.finish_branch(1 << 20).unwrap(), seed);
        writer.begin_branch().unwrap();
        writer.write_column(&cells, &mut encoded, |c| c.sum.to_bits());
        assert!(writer.finish_branch(0).is_none());
    }

    #[test]
    fn exact_columns_survive_runs_collisions_low_bits_and_signs() {
        let mut writer = Columns::new();
        let mut reader = Columns::new();
        let mut stream = Vec::new();
        let mut cells = Vec::new();
        let mut seed = 91283u64;
        for i in 0..10000 {
            seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1);
            let a = f64::from_bits(seed & 0xffefffffffffffff);
            let value = match i % 12 {
                0 => 0.0,
                1 => -0.0,
                2 => 0.25,
                3 => -0.25,
                4 => f64::MIN_POSITIVE,
                5 => f64::from_bits(1),
                6 => 1e18,
                7 => f64::MAX,
                _ => a,
            };
            cells.push(Cell {
                regret: value,
                sum: value.abs(),
            });
        }
        for n in [1, 2, 63, 64, 65, 128, 129] {
            cells.extend(vec![
                Cell {
                    regret: -1.5,
                    sum: 0.0
                };
                n
            ]);
            cells.push(Cell::default());
        }
        for _ in 0..2 {
            writer.write_column(&cells, &mut stream, |c| c.regret.to_bits());
            writer.write_column(&cells, &mut stream, |c| c.sum.to_bits());
        }
        let mut input = stream.as_slice();
        for _ in 0..2 {
            let restored = reader.decode(&mut input, cells.len()).unwrap();
            for (a, b) in cells.iter().zip(restored) {
                assert_eq!(a.regret.to_bits(), b.regret.to_bits());
                assert_eq!(a.sum.to_bits(), b.sum.to_bits());
            }
        }
        assert!(input.is_empty());
    }

    #[test]
    fn rejects_invalid_tokens_missing_dictionary_overruns_and_nonfinite_values() {
        for mut bad in [
            &[1u8][..],
            &[64][..],
            &[128, 0][..],
            &[192][..],
            &[176][..],
            &[0xa7, 1][..],
            &[0, 0xb0][..],
            &[0xa7, 0, 0, 0, 0, 0, 0, 240, 127][..],
        ] {
            assert!(Columns::new().decode(&mut bad, 1).is_err());
        }
    }
}
