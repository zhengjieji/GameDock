//! Expected chip values against a finite, position- and price-sensitive
//! response model. Integrate binomial response counts instead of sampling
//! an independent, sparse tree for every combination of blind parameters.
use super::{equity::Equity, schema::*};

struct Spot {
    pot: f64,
    old: f64,
    price: f64,
    cap: f64,
    behind: usize,
    previous: usize,
    width: f64,
    ip: bool,
    blind: f64,
    context: usize,
}

fn position(n: usize, p: usize, depth: f64, sb: f64, ante: f64, c: usize) -> Spot {
    let cap = depth - ante;
    let price = [1., 1., 1., 2.25, 3.5, 3., 9., 22., cap, cap][c].min(cap);
    let blind = if p + 1 == n {
        1.
    } else if p + 2 == n {
        sb
    } else {
        0.
    };
    let old = match c {
        6 => blind.max(2.25),
        7 => blind.max(7.).min(cap * 0.5),
        _ => blind,
    };
    let previous = [0, 1, 2, 1, 1, 2, 1, 1, 1, 2][c].min(n - 1);
    let behind = (n - 1 - p)
        .min(n - 1 - previous)
        .min(if c >= 6 { 1 } else { 8 });
    let blind_money = if behind >= 2 {
        1. + sb
    } else if behind == 1 {
        1.
    } else {
        0.
    };
    let pot = old + price * previous as f64 + blind_money + n as f64 * ante;
    let shove = (0.022 + 0.83 / depth).min(0.35);
    let width = [
        1.,
        0.56,
        0.52,
        0.28,
        0.20,
        0.22,
        0.092,
        0.043,
        shove,
        0.75 * shove,
    ][c];
    Spot {
        pot,
        old,
        price,
        cap,
        behind,
        previous,
        width,
        ip: p + 3 == n || (n == 2 && p == 0),
        blind: blind_money / behind.max(1) as f64,
        context: c,
    }
}

fn binomial(n: usize, k: usize, p: f64) -> f64 {
    let ways = (0..k).fold(1., |v, i| v * (n - i) as f64 / (i + 1) as f64);
    ways * p.powi(k as i32) * (1. - p).powi((n - k) as i32)
}
struct Branch {
    weight: f64,
    gross: f64,
    width: f64,
    callers: usize,
    left: f64,
    cost: f64,
    squeeze: bool,
}

fn branches(s: &Spot, target: f64) -> Vec<Branch> {
    let cost = target - s.old;
    let aggressive = target > s.price;
    let flat = if target <= 1. {
        0.44
    } else {
        (0.29 * (2.4 / target).powf(0.64)).min(0.48)
    };
    let p_prior = if !aggressive {
        1.
    } else {
        (flat / s.width * if s.context >= 3 { 1.14 } else { 1.08 }).clamp(0.17, 0.96)
    };
    let p_late = if target <= 1. && s.behind == 1 {
        1.
    } else {
        let defense = if s.behind == 1 && s.blind == 1. {
            1.42
        } else {
            0.58
        };
        (flat * (1. + defense * s.blind)).min(1.)
    };
    let mut out = Vec::new();
    for earlier in 0..=s.previous {
        for later in 0..=s.behind {
            let weight = binomial(s.previous, earlier, p_prior) * binomial(s.behind, later, p_late);
            if weight <= 0. {
                continue;
            }
            let callers = earlier + later;
            if callers == 0 {
                // Unopened limps face at least the BB, who can check.
                if target <= 1. {
                    out.push(Branch {
                        weight,
                        gross: s.pot + cost,
                        width: 1.,
                        callers: 1,
                        left: s.cap - target,
                        cost,
                        squeeze: false,
                    });
                } else {
                    out.push(Branch {
                        weight,
                        gross: s.pot,
                        width: 1.,
                        callers: 0,
                        left: 0.,
                        cost: 0.,
                        squeeze: false,
                    });
                }
                continue;
            }
            let prior = s.width * p_prior;
            let width = if later == 0 {
                prior
            } else if earlier == 0 {
                p_late
            } else {
                (prior * p_late).sqrt()
            };
            let gross = s.pot
                + cost
                + earlier as f64 * (target - s.price)
                + later as f64 * (target - s.blind);
            let left = s.cap - target;
            let can_raise = left > 0. && (aggressive || later > 0);
            let bump = if can_raise {
                (0.17 * callers as f64).min(0.58)
            } else {
                0.
            };
            out.push(Branch {
                weight: weight * (1. - bump),
                gross,
                width,
                callers,
                left,
                cost,
                squeeze: false,
            });
            if bump > 0. {
                let more = (target * 2.25).min(left);
                out.push(Branch {
                    weight: weight * bump,
                    gross: gross + 2. * more,
                    width: 0.20 * width,
                    callers: 1,
                    left: left - more,
                    cost: cost + more,
                    squeeze: true,
                });
            }
        }
    }
    out
}

fn value(s: &Spot, hero: &Equity, target: f64, paths: &[Branch]) -> f64 {
    let mut ev = 0.;
    let invested = target - s.old;
    for a in paths {
        if a.callers == 0 {
            ev += a.weight * a.gross;
            continue;
        }
        let equity = hero.against(a.width, a.callers);
        // Realization rises in position and with hands that can continue
        // against pressure. No discount when the stacks are already in.
        let pressure = (a.left / (a.left + a.gross)).min(1.);
        let quality = (1. - hero.percentile).powi(3);
        let discount = (0.34
            - 0.18 * quality
            - 0.08 * f64::from(s.ip)
            - 0.05 * f64::from(hero.suited)
            - 0.055 * f64::from(hero.pair)
            - 0.035 * f64::from(target > s.price)
            + 0.024 * (a.callers - 1) as f64)
            .clamp(0., 0.55);
        let net = a.gross * equity * (1. - pressure * discount) - a.cost;
        ev += a.weight * if a.squeeze { net.max(-invested) } else { net };
    }
    // Very large overbets are particularly sensitive to misspecified tails.
    let excess = (target - s.price - s.pot).max(0.);
    ev - 0.055 * excess - 0.12 * (excess - 2. * s.pot).max(0.)
}

fn quantize(mut values: [f64; 5], temperature: f64) -> Mix {
    let best = values.iter().copied().fold(f64::NEG_INFINITY, f64::max);
    let mut total = 0.;
    for v in &mut values {
        *v = ((*v - best) / temperature).exp();
        total += *v;
    }
    let mut out = [0; 5];
    for (v, x) in values.iter_mut().zip(out.iter_mut()) {
        *v = *v * UNITS as f64 / total;
        *x = v.floor() as u8;
        *v -= f64::from(*x);
    }
    for _ in out.iter().sum::<u8>()..UNITS {
        let i = (0..5)
            .max_by(|&i, &j| values[i].total_cmp(&values[j]))
            .unwrap();
        out[i] += 1;
        values[i] = -1.;
    }
    out
}

fn chart(s: Spot, grid: &[Equity]) -> [Mix; CLASSES] {
    let free = s.old >= s.price;
    let after = s.pot + s.price - s.old;
    let sizes = if s.context < 3 {
        [
            2.25 + 0.75 * s.previous as f64,
            3.25 + 1.25 * s.previous as f64,
        ]
    } else {
        [s.price + after * 0.65, s.price + after * 1.1]
    };
    let mut candidates = Vec::new();
    for (a, target) in [s.price, sizes[0], sizes[1], s.cap].into_iter().enumerate() {
        if (a == 1 || a == 2) && target >= s.cap || (a == 3 && s.price >= s.cap) {
            continue;
        }
        candidates.push((a + 1, target, branches(&s, target)));
    }
    std::array::from_fn(|i| {
        let mut values = [f64::NEG_INFINITY; 5];
        if !free {
            values[0] = 0.;
        }
        for (a, t, paths) in &candidates {
            values[*a] = value(&s, &grid[i], *t, paths);
        }
        quantize(values, 0.065 * after.sqrt().max(1.))
    })
}

pub fn generate(grid: &[Equity]) -> Vec<[Mix; CLASSES]> {
    let mut out = Vec::with_capacity(BLOCKS);
    for n in 2..=9 {
        for p in 0..n {
            for (d, &depth) in DEPTHS.iter().enumerate() {
                for (r, &sb) in RATIOS.iter().enumerate() {
                    for (a, &ante) in ANTES.iter().enumerate() {
                        for c in 0..CONTEXTS.len() {
                            assert_eq!(out.len(), index(n, p, d, r, a, c));
                            out.push(chart(position(n, p, depth, sb, ante, c), grid));
                        }
                    }
                }
            }
        }
    }
    assert_eq!(out.len(), BLOCKS);
    out
}
