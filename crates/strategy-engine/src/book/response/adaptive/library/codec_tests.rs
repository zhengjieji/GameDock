use super::*;
use crate::book::response::adaptive::tests::{menu, three};

// Small deterministic serialization fixture, not a measured strategy.
fn fixture(game: &Game<'_>) -> Fitted {
    let n = game.options.len();
    let mut root = (0..CLASSES).map(|_| Root::new(n)).collect::<Vec<_>>();
    game.initialize_openings(&mut root).unwrap();
    for (i, r) in root.iter_mut().enumerate() {
        r.visits = DEALS / CLASSES + usize::from(i < DEALS % CLASSES);
        r.average.fill(1. / n as f64);
        r.regret[0] = -0.;
        r.regret[n - 1] = -(i as f64);
        r.variation = 0.5;
    }
    let adjusted = !root[0].prior.is_empty();
    let original = adjusted.then(|| root.iter().map(|r| r.average.clone()).collect());
    if adjusted {
        root[0].average[0] -= 0.01;
        root[0].average[1] += 0.01;
    }
    Fitted {
        rules: Rules::CURRENT,
        original,
        adjustment_per_class: if adjusted { 256 } else { 0 },
        root,
        cells: HashMap::new(),
    }
}

fn compare(game: &Game<'_>, choices: &[Value], policy: &Fitted) {
    let bytes = encode(policy).unwrap();
    let restored = decode(&bytes, game).unwrap();
    assert_eq!(bytes, encode(&restored).unwrap());
    assert_eq!(policy.original, restored.original);
    assert_eq!(policy.adjustment_per_class, restored.adjustment_per_class);
    for (a, b) in policy.root.iter().zip(&restored.root) {
        assert_eq!(a.visits, b.visits);
        assert_eq!(a.variation.to_bits(), b.variation.to_bits());
        for (x, y) in [
            (&a.prior, &b.prior),
            (&a.average, &b.average),
            (&a.regret, &b.regret),
        ] {
            assert_eq!(x.len(), y.len());
            assert!(x.iter().zip(y).all(|(p, q)| p.to_bits() == q.to_bits()));
        }
    }
    assert_eq!(policy.cells.len(), restored.cells.len());
    for (key, p) in &policy.cells {
        assert_eq!(p.map(f64::to_bits), restored.cells[key].map(f64::to_bits));
    }
    assert_eq!(
        game.evaluate(policy, 83, 25, choices).unwrap(),
        game.evaluate(&restored, 83, 25, choices).unwrap()
    );
}

#[test]
fn adjusted_and_sparse_responses_are_independent_of_holes_and_map_order() {
    let mut choices = menu();
    let h = three([51, 50]);
    let game = Game::new(&h, 1, &choices).unwrap();
    let mut p = fixture(&game);
    for k in 0..CLASSES as u8 {
        let x = k as f64 / CLASSES as f64;
        p.cells.insert((Line::root(2).path, k), [x, 1. - x, 0., 0.]);
    }
    p.cells
        .insert((Line::root(1).path, 2), [0.3, 0.35, 0.2, 0.15]);
    p.cells.insert(
        (Line::root(2).push(0, Play::Fold).path, 3),
        [0., 1., 0., 0.],
    );
    p.cells.insert(
        (Line::root(2).push(1, Play::Call).path, 168),
        [0.5, 0.5, 0., 0.],
    );
    compare(&game, &choices, &p);
    let bytes = encode(&p).unwrap();
    let mut entries = p.cells.drain().collect::<Vec<_>>();
    entries.reverse();
    p.cells = entries.into_iter().collect();
    choices.reverse();
    let h2 = three([2, 23]);
    let other = Game::new(&h2, 1, &choices).unwrap();
    assert_eq!(encode(&p).unwrap(), bytes);
    assert_eq!(encode(&decode(&bytes, &other).unwrap()).unwrap(), bytes);
    compare(&other, &choices, &p);
}

#[test]
fn jam_table_requires_all_169_classes_and_terminal_games_need_none() {
    let m = menu();
    let choices = [m[0].clone(), m[3].clone()];
    let mut h = Hand::new(vec![100, 100], 0, 1, 2).unwrap();
    let game = Game::new(&h, 0, &choices).unwrap();
    let mut p = fixture(&game);
    let jam = Line::root(1).path;
    for k in 0..CLASSES as u8 {
        p.cells.insert((jam, k), [0.25, 0.75, 0., 0.]);
    }
    compare(&game, &choices, &p);
    p.cells.remove(&(jam, 7));
    assert!(decode(&encode(&p).unwrap(), &game).is_err());
    h.act(0, "all_in", 0).unwrap();
    let game = Game::new(&h, 1, &m[..2]).unwrap();
    compare(&game, &m[..2], &fixture(&game));
}

#[test]
fn malformed_roots_limits_truncation_and_trailing_bytes_are_rejected() {
    let h = three([50, 51]);
    let game = Game::new(&h, 1, &menu()).unwrap();
    let mut p = fixture(&game);
    let bytes = encode(&p).unwrap();
    for len in [0, 1, 2, 5, 7, 23, bytes.len() / 2, bytes.len() - 1] {
        assert!(decode(&bytes[..len], &game).is_err());
    }
    let mut extra = bytes.clone();
    extra.push(0);
    assert!(decode(&extra, &game).is_err());
    let bad = |start: usize, data: &[u8]| {
        let mut b = bytes.clone();
        b[start..start + data.len()].copy_from_slice(data);
        assert!(decode(&b, &game).is_err(), "offset {start}");
    };
    bad(0, &[255]); // menu width
    bad(1, &255u16.to_le_bytes()); // adjustment
    bad(3, &u32::MAX.to_le_bytes()); // impossible cell count
    bad(3, &(MAX_CELLS as u32).to_le_bytes()); // forged count, too few bytes
    bad(7, &u32::MAX.to_le_bytes()); // training budget
    bad(11, &(-0.1f64).to_le_bytes()); // variation
    bad(19, &f64::INFINITY.to_le_bytes()); // regret
    bad(51, &f64::NAN.to_le_bytes()); // adjusted row
    bad(83, &0.017295f64.to_le_bytes()); // does not match public prior
    bad(115, &0.5f64.to_le_bytes()); // original row
    p.rules = Rules::V25;
    assert!(encode(&p).is_err());
    p.rules = Rules::CURRENT;
    p.root[0].average = vec![1., 0., 0., 0.];
    assert!(encode(&p).is_err()); // larger than the pairwise transfer bound
    p.root.pop();
    assert!(encode(&p).is_err());
}

#[test]
fn paths_classes_and_sparse_masks_are_checked_against_the_live_menu() {
    let h = Hand::new(vec![100, 100, 100], 0, 1, 2).unwrap();
    let game = Game::new(&h, 0, &menu()).unwrap();
    let mut p = fixture(&game);
    let start = encode(&p).unwrap().len();
    let jam = Line::root(3);
    let one = [0., 1., 0., 0.];
    p.cells.insert((jam.path, 0), one);
    p.cells.insert((jam.path, 1), one);
    let bytes = encode(&p).unwrap();
    assert_eq!(&bytes[start..], &[1, 35, 2, 0, 0x22, 1, 0x22]);
    decode(&bytes, &game).unwrap();
    for (off, v) in [
        (0, 0),
        (0, 15),
        (1, 0),
        (1, 31),
        (1, 32),
        (1, 36),
        (2, 0),
        (2, 3),
        (3, 169),
        (4, 0),
        (4, 0x11 + 1),
        (4, 0x34),
        (4, 0xff),
        (5, 0),
        (6, 0x11 + 1),
    ] {
        let mut bad = bytes.clone();
        bad[start + off] = v;
        assert!(decode(&bad, &game).is_err(), "offset {off} value {v}");
    }
    let mut single = |path: u128, k: u8, mass: Mass| {
        p.cells.clear();
        p.cells.insert((path, k), mass);
        assert!(encode(&p).and_then(|b| decode(&b, &game)).is_err());
    };
    single(jam.path, 169, one);
    single(jam.path, 0, [0., 0., 0., 1.]); // jam reopens no raise
    single(jam.path, 0, [0., f64::NAN, 0., 0.]);
    single(jam.path, 0, [0.2, 0.3, 0., 0.]);
    single(jam.path, 0, [1., 0.25, -0.25, 0.]);
    single((jam.path << 1) | 1, 0, one); // incomplete final action
    single(jam.push(3, Play::Jam).path, 0, one);
    single(jam.push(0, Play::Fold).push(0, Play::Fold).path, 0, one);
    single(
        Line::root(1).push(1, Play::Call).push(0, Play::Check).path,
        0,
        one,
    );
    single(u128::MAX, 0, one);
}

#[test]
fn probabilities_are_bit_exact_even_when_no_component_can_be_elided() {
    for p in [
        [0., 0., 1., 0.],
        [0.2, 0.8, 0., 0.],
        [1. / 3., 1. / 3., 1. / 3., 0.],
        [f64::from_bits(1), -0., 1., 0.],
    ] {
        let tag = mask(&p);
        let mut bytes = vec![tag];
        for (i, x) in p.iter().enumerate() {
            if tag & (1 << i) != 0 && tag >> 4 != i as u8 + 1 {
                bytes.extend_from_slice(&x.to_le_bytes());
            }
        }
        let mut input = Reader(&bytes);
        assert_eq!(
            input.mass(4).unwrap().map(f64::to_bits),
            p.map(f64::to_bits)
        );
        assert!(input.0.is_empty());
    }
    assert_eq!(mask(&[1. / 3., 1. / 3., 1. / 3., 0.]), 7);
    assert_eq!(mask(&[0., 1., 0., 0.]), 0x22);
}
