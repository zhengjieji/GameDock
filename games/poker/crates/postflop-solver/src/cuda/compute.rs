//! Transfer the public tree once, then keep reach, values and CFR state on device.
use super::{
    driver::{Device, DevicePtr, Kernel},
    Backend, Deck, Node, Pass,
};
use crate::tree::Next;
use crate::Profile;
use serde_json::{json, Value};
use std::time::Instant;
#[path = "river.rs"]
mod river;
type Result<T> = std::result::Result<T, String>;

// Keep strategy transfers bounded even when the device holds hundreds of
// millions of cells. Device edges use BFS, strategy storage follows DFS so
// both upload and download visit the host tree in contiguous windows.
const WINDOW: usize = 1 << 20;
// All nodes in a layer are independent. Tiling the reverse pass keeps
// terminal scratch O(tile * hands) instead of O(widest layer * hands).
const SCAN_TILE: u32 = 8192;
const STRIDE: usize = std::mem::size_of::<[f64; 3]>();
#[derive(Default)]
struct Plan {
    nodes: Vec<[u32; 8]>,
    edges: Vec<[u32; 4]>,
    cell_count: usize,
    locks: Vec<u8>,
    layers: Vec<(u32, u32)>,
}
impl Plan {
    fn flatten(root: &Node, deck: &Deck, device: &mut Device) -> Result<(Self, DevicePtr)> {
        let mut plan = Self::default();
        let mut policy = Vec::new();
        let mut queue = vec![(root, 0u32, 0u32)];
        let mut base = 0;
        while base < queue.len() {
            let stop = queue.len();
            plan.layers.push((base as u32, (stop - base) as u32));
            for ix in base..stop {
                let (node, parent, action) = queue[ix];
                let k = node.actions.len();
                let hands = deck.hands[node.actor].len();
                if !(1..=11).contains(&k)
                    || node.cells.len() != k * hands
                    || node.cells.len() > WINDOW
                {
                    return Err("Unsupported CUDA row dimensions".into());
                }
                plan.cell_count += node.cells.len();
                plan.nodes.push([
                    node.actor as u32,
                    deck.boards[node.board].score_id as u32,
                    plan.edges.len() as u32,
                    k as u32,
                    0,
                    parent,
                    action,
                    if node.locked.is_empty() {
                        u32::MAX
                    } else {
                        plan.locks.len() as u32
                    },
                ]);
                plan.locks.extend(node.locked.iter().copied().map(u8::from));
                let street = deck.boards[node.board].cards.len();
                for (a, edge) in node.actions.iter().enumerate() {
                    let first = queue.len() as u32;
                    let mut push = |child| queue.push((child, ix as u32, a as u32));
                    let entry = match &edge.next {
                        Next::Fold(winner, u) => [2 + *winner as u32, 0, 0, (2. * u) as u32],
                        Next::Show(u) => [
                            1,
                            0,
                            (street..5).map(|len| (48 - len) as u32).product(),
                            (2. * u) as u32,
                        ],
                        Next::Same(next) => {
                            push(next.as_ref());
                            [0, first, 1, 1]
                        }
                        Next::Deal(lanes) => {
                            for (_, child) in lanes.iter().flatten() {
                                push(child)
                            }
                            [0, first, queue.len() as u32 - first, (48 - street) as u32]
                        }
                    };
                    plan.edges.push(entry);
                }
            }
            base = stop;
        }
        let target = device.reserve(plan.cell_count * STRIDE)?;
        let mut order: Vec<_> = queue
            .iter()
            .enumerate()
            .map(|(ix, (n, _, _))| (n.id, ix, *n))
            .collect();
        order.sort_unstable_by_key(|x| x.0);
        let mut buffer = Vec::with_capacity(WINDOW.min(plan.cell_count));
        let mut first = 0;
        for (_, ix, node) in order {
            if buffer.len() + node.cells.len() > WINDOW {
                device.upload_cells(target + (first * STRIDE) as u64, &buffer)?;
                first += buffer.len();
                buffer.clear();
            }
            plan.nodes[ix][4] = (first + buffer.len()) as u32;
            policy.resize(node.cells.len(), 0.);
            node.write_policy(false, &mut policy);
            buffer.extend(
                node.cells
                    .iter()
                    .zip(&policy)
                    .map(|(c, &p)| [c.regret, c.sum, p]),
            );
        }
        if first + buffer.len() != plan.cell_count {
            return Err("CUDA layout mismatch".into());
        }
        device.upload_cells(target + (first * STRIDE) as u64, &buffer)?;
        Ok((plan, target))
    }
}
pub(crate) struct Compute {
    device: Device,
    reach_all: Kernel,
    update_rows: Kernel,
    nodes: DevicePtr,
    edges: DevicePtr,
    locks: DevicePtr,
    cells: DevicePtr,
    weights: DevicePtr,
    scores: DevicePtr,
    score_bytes: usize,
    scan: Option<river::Scan>,
    reach: DevicePtr,
    n: u32,
    l: u32,
    r: u32,
    layers: Vec<(u32, u32)>,
    reverse: Vec<(u32, u32)>,
    cell_count: usize,
    state: Vec<[f64; 3]>,
    steps: usize,
    readbacks: usize,
    setup_ms: f64,
}
// CUDA copies scalar parameters during launch. References point at live
// u32/f64/CUdeviceptr values, in the exact order of the kernel declarations.
macro_rules! launch{
 ($device:expr,$kernel:expr,$threads:expr,$($arg:expr),+) => {{
   let mut args=[$(std::ptr::from_ref(&$arg).cast_mut().cast()),+];
   unsafe{$device.launch(&$kernel,$threads,&mut args)}
 }}
}
// A river with at least five matchup slots uses two bits per slot,
// rounded to full 32-lane ballots. Smaller rivers cost less as i16.
// At most 44 unblocked rivers remain on the turn, so i8 is exact there.
// Align each row and keep the two high bits free as device-side tags.
fn matrix(
    d: &mut Device,
    deck: &Deck,
    l: u32,
    r: u32,
    nodes: &mut [[u32; 8]],
) -> Result<(DevicePtr, usize)> {
    let width = l * r;
    let packed_stride = width.div_ceil(32) * 32;
    let mut bytes = 0usize;
    let mut addresses = Vec::with_capacity(deck.representatives.len());
    for &id in &deck.representatives {
        let (alignment, tag, size) = match deck.boards[id].cards.len() {
            5 if width > 4 => (4, 1 << 31, packed_stride / 4),
            4 => (1, 1 << 30, width),
            _ => (2, 0, 2 * width),
        };
        bytes = bytes.next_multiple_of(alignment);
        addresses.push(bytes as u32 | tag);
        bytes += size as usize;
        if bytes > 768 * 1024 * 1024 {
            return Err("CUDA workspace exceeds 768 MiB".into());
        }
    }
    for node in nodes {
        node[1] = addresses[node[1] as usize];
    }
    let mut layers: [Vec<u32>; 3] = std::array::from_fn(|_| Vec::new());
    let mut next = vec![];
    let mut children = vec![];
    let h = (l + r) as usize;
    let mut ranks = vec![0u32; deck.representatives.len() * h];
    for (i, &id) in deck.representatives.iter().enumerate() {
        let b = &deck.boards[id];
        debug_assert_eq!(b.score_id, i);
        layers[b.cards.len() - 3].push(i as u32);
        next.push([children.len() as u32, b.next.len() as u32, addresses[i]]);
        children.extend(
            b.next
                .iter()
                .map(|(_, id)| addresses[deck.boards[*id].score_id]),
        );
        for s in [0, 1] {
            for row in &b.order[s] {
                // Zero denotes a blocked hand. Ordinals compare within one board only.
                let offset = i * h + row.index as usize + if s == 1 { l as usize } else { 0 };
                ranks[offset] = u32::from(row.rank) + 1;
            }
        }
    }
    let masks: Vec<u64> = deck
        .hands
        .iter()
        .flatten()
        .map(|c| (1u64 << c.ids[0]) | (1u64 << c.ids[1]))
        .collect();
    let masks = d.send(&masks)?;
    let ranks = d.send(&ranks)?;
    let next = d.send(&next)?;
    let children = d.send(&children)?;
    let scores = d.reserve(bytes)?;
    let f = d.function(c"payoff")?;
    for (street, layer) in layers
        .iter()
        .enumerate()
        .rev()
        .filter(|(_, v)| !v.is_empty())
    {
        let stride = if street == 2 && width > 4 {
            packed_stride
        } else {
            width
        };
        let ids = d.send(layer)?;
        let count = layer.len() as u32;
        launch!(
            d,
            f,
            count * stride,
            ids,
            next,
            children,
            ranks,
            masks,
            scores,
            l,
            r,
            count,
            stride
        )?;
    }
    d.wait()?;
    Ok((scores, bytes))
}
impl Compute {
    pub fn start(
        deck: &Deck,
        root: &Node,
        backend: Backend,
        profile: Profile,
    ) -> Result<Option<Self>> {
        match backend {
            Backend::Cpu => Ok(None),
            Backend::Cuda => Self::new(deck, root, profile).map(Some),
            // Small Windows turn trees spend more time launching kernels than
            // computing. Linux driver launch overhead is lower in local tests.
            Backend::Auto
                if deck.boards[0].cards.len() == 3
                    || (deck.boards[0].cards.len() == 4
                        && (cfg!(target_os = "linux") || deck.pairs >= 256)) =>
            {
                Ok(Self::new(deck, root, profile).ok())
            }
            Backend::Auto => Ok(None),
        }
    }
    fn new(deck: &Deck, root: &Node, profile: Profile) -> Result<Self> {
        let start = Instant::now();
        let mut device = Device::new(profile)?;
        let (mut plan, cells) = Plan::flatten(root, deck, &mut device)?;
        let n = plan.nodes.len() as u32;
        let l = deck.hands[0].len() as u32;
        let r = deck.hands[1].len() as u32;
        let weights: Vec<_> = deck.hands.iter().flatten().map(|c| c.weight).collect();
        let use_scan = profile != Profile::Standard && l.min(r) >= 8 && l.max(r) >= 32;
        let reach_all = device.function(if use_scan {
            c"reach_layer"
        } else {
            c"reach_all"
        })?;
        let update_rows = device.function(c"update_rows")?;
        let weights = device.send(&weights)?;
        let mut reverse = Vec::new();
        for &(base, count) in plan.layers.iter().rev() {
            let step = if use_scan { SCAN_TILE } else { count };
            for offset in (0..count).step_by(step as usize) {
                reverse.push((base + offset, step.min(count - offset)));
            }
        }
        let scan = if use_scan {
            let largest = reverse.iter().map(|x| x.1).max().unwrap_or_default();
            Some(river::Scan::new(&mut device, deck, &plan.nodes, largest)?)
        } else {
            None
        };
        let (scores, score_bytes) = matrix(&mut device, deck, l, r, &mut plan.nodes)?;
        let nodes = device.send(&plan.nodes)?;
        let edges = device.send(&plan.edges)?;
        let locks = device.send(&plan.locks)?;
        let reach = device.reserve((l + r) as usize * n as usize * 8)?;
        Ok(Self {
            device,
            reach_all,
            update_rows,
            nodes,
            edges,
            locks,
            cells,
            weights,
            scores,
            score_bytes,
            scan,
            reach,
            reverse,
            n,
            l,
            r,
            layers: plan.layers,
            cell_count: plan.cell_count,
            state: vec![[0.; 3]; WINDOW.min(plan.cell_count)],
            steps: 0,
            readbacks: 0,
            setup_ms: start.elapsed().as_secs_f64() * 1000.,
        })
    }
    pub fn step(&mut self, pass: Pass) -> Result<()> {
        let Pass::Train {
            weight,
            positive,
            negative,
        } = pass
        else {
            return Err("Expected a training pass".into());
        };
        for seat in [0u32, 1] {
            if self.scan.is_some() {
                for &(base, count) in &self.layers {
                    launch!(
                        self.device,
                        self.reach_all,
                        count * (self.l + self.r),
                        self.nodes,
                        self.cells,
                        self.weights,
                        self.reach,
                        self.l,
                        self.r,
                        base,
                        count
                    )?;
                }
            } else {
                launch!(
                    self.device,
                    self.reach_all,
                    self.n * (self.l + self.r),
                    self.nodes,
                    self.cells,
                    self.weights,
                    self.reach,
                    self.l,
                    self.r,
                    self.n
                )?;
            }
            let combos = if seat == 0 { self.l } else { self.r };
            for &(base, count) in &self.reverse {
                let precomputed = if let Some(scan) = &self.scan {
                    launch!(
                        self.device,
                        scan.kernel,
                        count * 128,
                        self.nodes,
                        self.edges,
                        self.cells,
                        self.reach,
                        scan.board_ids,
                        scan.order,
                        scan.windows,
                        scan.scratch,
                        self.l,
                        self.r,
                        seat,
                        base,
                        self.scores
                    )?;
                    scan.scratch
                } else {
                    0u64
                };
                launch!(
                    self.device,
                    self.update_rows,
                    count * combos,
                    self.nodes,
                    self.edges,
                    self.locks,
                    self.scores,
                    self.reach,
                    self.cells,
                    self.l,
                    self.r,
                    seat,
                    base,
                    count,
                    weight,
                    positive,
                    negative,
                    precomputed
                )?;
            }
        }
        self.steps += 1;
        if self.cell_count > 6_000_000 || self.steps.is_multiple_of(8) {
            self.device.wait()?;
        }
        Ok(())
    }

    pub fn sync(&mut self, root: &mut Node) -> Result<()> {
        let mut first = 0;
        let mut next = 0;
        let mut end = 0;
        self.readbacks += 1;
        root.walk_mut(&mut |node| {
            if next + node.cells.len() > end {
                first = next;
                end = self.cell_count.min(first + self.state.len());
                if next + node.cells.len() > end {
                    return Err("CUDA readback bounds".into());
                }
                self.device.cells(
                    self.cells + (first * STRIDE) as u64,
                    &mut self.state[..end - first],
                )?;
            }
            let base = next - first;
            next += node.cells.len();
            for (dst, src) in node.cells.iter_mut().zip(&self.state[base..]) {
                if !src.iter().all(|v| v.is_finite())
                    || src[1] < 0.
                    || !(0.0..=1.0).contains(&src[2])
                {
                    return Err("Nonfinite CUDA state".into());
                }
                [dst.regret, dst.sum, _] = *src;
            }
            Ok(())
        })?;
        if next != self.cell_count {
            return Err("CUDA readback size mismatch".into());
        }
        Ok(())
    }
    pub fn info(&self) -> Value {
        json!({"river_scan":self.scan.is_some(),"ordered_terminal":self.scan.is_some(),"device":self.device.name,"setup_ms":self.setup_ms,"workspace_bytes":self.device.bytes,"score_bytes":self.score_bytes,"iterations":self.steps,"readbacks":self.readbacks,"layers":self.layers.len(),"precision":"f64"})
    }
}
