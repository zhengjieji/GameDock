// PokerLab, MIT. One thread per board/pair for the runout table,
// then one per information set at each depth for alternating CFR.
using u32 = unsigned;
using u64 = unsigned long long;
constexpr int BLOCKED = -32768;
struct Node {
    u32 actor, board, first, actions, cells, parent, parentAction, locks;
};
struct Edge { u32 kind, first, count, twice; };
struct Cell { double regret, sum, prob; };
struct Board { u32 first, count, address; };
// A byte offset with bit 31 for a packed river, bit 30 for an i8 turn.
// Two bit planes per warp distinguish loss, tie, win, blocked. Intermediate
// streets still need signed sums over all legal rivers and turns.
constexpr u32 PACKED = 0x80000000u;
constexpr u32 TURN = 0x40000000u;
__device__ __forceinline__ int lookup(const unsigned char *scores,u32 address,u32 pair) {
    if (address & TURN) {
        int v=reinterpret_cast<const signed char*>(scores+(address&~TURN))[pair];
        return v==-128 ? BLOCKED : v;
    }
    if (!(address & PACKED))
        return reinterpret_cast<const short*>(scores+address)[pair];
    const auto bits=reinterpret_cast<const u32*>(scores+(address&~PACKED)) + 2*(pair>>5);
    u32 lane=pair&31;
    int code=((bits[0]>>lane)&1) | (((bits[1]>>lane)&1)<<1);
    return code==3 ? BLOCKED : code-1;
}

extern "C" __global__ void payoff(
    const u32* ids, const Board* next, const u32* children, const u32* ranks,
    const u64* holes, unsigned char* scores, u32 left, u32 right, u32 count,u32 stride) {
    u32 t = blockDim.x * blockIdx.x + threadIdx.x;
    const u32 width = left * right;
    if (t >= count * stride) return;
    const u32 board = ids[t/stride], pair = t%stride;
    const Board br=next[board];
    int result=BLOCKED;
    // Padding lanes stay active until the two full-warp ballots.
    if (pair<width) {
      const u32 i = pair / right, j = left + pair % right;
      u32 x = ranks[board*(left + right)+i], y = ranks[board*(left + right)+j];
      if (x && y && !(holes[i] & holes[j])) {
        if (!br.count) {
            result = (x > y) - (x < y);
        } else {
            result = 0;
            for (u32 k=0; k<br.count; k++) {
                int v = lookup(scores,children[br.first+k],pair);
                if (v!=BLOCKED) result += v;
            }
        }
      }
    }
    if (br.address&PACKED) {
        const u32 code=result==BLOCKED?3:result+1;
        const u32 lo=__ballot_sync(0xffffffffu,code&1);
        const u32 hi=__ballot_sync(0xffffffffu,code&2);
        if (!(pair&31)) {
            auto bits=reinterpret_cast<u32*>(scores+(br.address&~PACKED))+2*(pair>>5);
            bits[0]=lo;
            bits[1]=hi;
        }
    } else if (br.address&TURN) {
        reinterpret_cast<signed char*>(scores+(br.address&~TURN))[pair]=
            (signed char)(result==BLOCKED?-128:result);
    } else {
        reinterpret_cast<short*>(scores+br.address)[pair]=(short)result;
    }
}

// Each information set has exactly one public path. Build both players'
// reach by walking parent links, without including a chance probability.
extern "C" __global__ void reach_all(
    const Node* nodes, const Cell* state, const double* weights,
    double* reach, u32 left, u32 right, u32 count) {
    u32 t = blockDim.x * blockIdx.x + threadIdx.x;
    u32 width = left+right;
    if (t >= count*width) return;
    u32 n = t/width, idx = t%width, seat = idx>=left;
    double value = weights[idx];
    if (seat) idx-=left;
    while (n) {
        const u32 action = nodes[n].parentAction;
        n = nodes[n].parent;
        const Node p = nodes[n];
        if (p.actor==seat) value *= state[p.cells + idx*p.actions + action].prob;
    }
    reach[t] = value;
}

// On large trees the layers are already contiguous. Propagate parent
// reach in public action order, the same order as the CPU traversal.
extern "C" __global__ void reach_layer(
    const Node* nodes, const Cell* state, const double* weights, double* reach,
    u32 left, u32 right, u32 base, u32 count) {
    const u32 t=blockIdx.x*blockDim.x+threadIdx.x, width=left+right;
    if(t>=count*width) return;
    const u32 n=base+t/width, idx=t%width;
    const Node node=nodes[n];
    double v=n?reach[node.parent*width+idx]:weights[idx];
    if(n) {
        const Node parent=nodes[node.parent];
        if(parent.actor==(idx>=left)) {
            const u32 h=idx>=left?idx-left:idx;
            v*=state[parent.cells+h*parent.actions+node.parentAction].prob;
        }
    }
    reach[n*width+idx]=v;
}

// One block per decision. All 128 threads follow the same terminal list.
// The sorted order, intervals and duplicate indices depend on the board,
// not the path, action, iteration or counterfactual reach.
using u16 = unsigned short;
// Medium ranges fit in shared memory. Scan each rank slice in the CPU's
// reference order. In particular, adding wins then subtracting losses one
// hand at a time can perturb subsequent regret matching near a tie.
__device__ __forceinline__ double ordered_weight(
    const double* mass, const u16* order, const u16* bounds, bool fold,
    bool losses, double duplicate, const unsigned char* scores, u32 board,
    u32 seat, u32 h, u32 right, const double* global) {
    double v=0., total=0.;
    #pragma unroll
    for(u32 k=0;k<3;k++) {
        const u16* b=bounds+4*k;
        double part=0.;
        if(!k && global) {
            part=global[losses?b[2]:(fold?b[3]:b[1])];
        } else if(losses) {
            for(u32 j=b[3];j>b[2];) part+=mass[--j];
        } else {
            const u32 end=fold?b[3]:b[1];
            for(u32 j=b[0];j<end;j++) part+=mass[j];
        }
        if(!k) v=total=part;
        else v-=part;
    }
    v+=duplicate;
    if(v>total*1.e-6 || !total) return v;
    // A nearly blocked slice needs the direct legal sum. Iterate in
    // ascending rank order even for losses, as in Pool::weight.
    const u32 end=(losses||fold)?bounds[3]:bounds[1];
    v=0.;
    for(u32 i=losses?bounds[2]:bounds[0];i<end;i++) {
        const u32 j=order[i];
        if(lookup(scores,board,seat?j*right+h:h*right+j)!=BLOCKED) v+=mass[i];
    }
    return v;
}
// The full range needs two independently accumulated rank scans, one in
// each direction. Subtracting two parallel prefix sums can amplify rounding
// over many CFR iterations. Two lanes produce the exact global slices once
// per terminal. Each private card has at most 48 blocked hands to subtract.
// Five arrays of 1176 doubles and two sentinels fit in 48 KiB shared memory.
template<bool wide>
__device__ __forceinline__ void ordered_body(
    const Node* nodes, const Edge* edges, const Cell* state, const double* reach,
    const u32* board_ids, const u16* order, const u16* window, double* results,
    u32 left, u32 right, u32 seat, u32 base, const unsigned char* scores) {
    const u32 n=base+blockIdx.x, t=threadIdx.x;
    const Node node=nodes[n];
    const u32 mine=seat?right:left, theirs=seat?left:right, width=left+right;
    const u32 start=board_ids[n]*width;
    order+=3*(start+(seat?0:left));
    window+=13*(start+(seat?left:0));
    const double* const opp=reach+n*width+(seat?0:left);
    const Cell* const cells=state+node.cells;
    const bool own=node.actor==seat;
    __shared__ double mass[3*(wide?1176:256)];
    __shared__ double up[wide?1177:1];
    __shared__ double down[wide?1177:1];
    for(u32 a=0;a<node.actions;a++) {
        const Edge edge=edges[node.first+a];
        if(!edge.kind) continue;
        const bool fold=edge.kind!=1;
        if(!fold && !(node.board&PACKED)) {
            for(u32 h=t;h<mine;h+=128) results[2*(blockIdx.x*mine+h)]=1.e100;
            continue;
        }
        for(u32 i=t;i<3*theirs;i+=128) {
            const u32 j=order[i];
            mass[i]=j>=theirs?0.:(own?opp[j]:opp[j]*cells[j*node.actions+a].prob);
        }
        __syncthreads();
        if(wide) {
            const u32 count=window[3];
            if(!t) {
                double sum=0.;
                up[0]=0.;
                for(u32 j=0;j<count;j++) up[j+1]=(sum+=mass[j]);
            }
            if(t==1 && !fold) {
                double sum=0.;
                down[count]=0.;
                for(u32 j=count;j>0;j--) down[j-1]=(sum+=mass[j-1]);
            }
            __syncthreads();
        }
        for(u32 h=t;h<mine;h+=128) {
            const u16* const p=window+13*h;
            double v=0.;
            if(p[0]!=65535) {
                double dup=0.;
                if(fold && p[12]!=65535) {
                    const u32 j=p[12];
                    dup=own?opp[j]:opp[j]*cells[j*node.actions+a].prob;
                }
                const double plus=ordered_weight(mass,order,p,fold,false,dup,scores,node.board,seat,h,right,wide?up:nullptr);
                if(fold) v=plus*(((edge.kind-2)==seat?0.5:-0.5)*edge.twice);
                else v=(.5*edge.twice)*plus-(.5*edge.twice)*
                    ordered_weight(mass,order,p,false,true,0.,scores,node.board,seat,h,right,wide?down:nullptr);
            }
            results[2*(blockIdx.x*mine+h)+(fold?1:0)]=v;
        }
        __syncthreads();
    }
}

#define ORDERED_KERNEL(name, wide) \
extern "C" __global__ void name( \
    const Node* nodes, const Edge* edges, const Cell* state, const double* reach, \
    const u32* board_ids, const u16* order, const u16* window, double* results, \
    u32 left, u32 right, u32 seat, u32 base, const unsigned char* scores) { \
    ordered_body<wide>(nodes,edges,state,reach,board_ids,order,window,results,left,right,seat,base,scores); \
}
ORDERED_KERNEL(ordered_terminal, false)
ORDERED_KERNEL(wide_terminal, true)

// A stream orders layers from deepest back to root. Within a layer every
// player/hand row is independent. Only the updating seat changes its policy.
// Both forward passes finish before the reverse pass. An updating thread
// consumes its own reach exactly once. The opponent slice stays read-only.
// Reuse the consumed slot for that hand's counterfactual value. Parents
// only read it in a subsequent, stream-ordered dispatch.
extern "C" __global__ void update_rows(
    const Node* nodes, const Edge* edges, const unsigned char* locks,
    const unsigned char* scores, double* reach, Cell* state,
    u32 left, u32 right, u32 seat, u32 base, u32 count,
    double weight, double positive, double negative, const double* precomputed) {
    const u32 t = blockDim.x * blockIdx.x + threadIdx.x;
    const u32 mine = seat ? right:left, theirs = seat ? left:right;
    if (t>=mine*count) return;
    const u32 n=base+t/mine, hand=t%mine;
    const Node node=nodes[n];
    const bool own=node.actor==seat;
    const u32 k=node.actions;
    const u32 slot=(seat?left:0)+hand;
    const double* const r=reach + n*(left+right);
    const double* const opp=r+(seat?0:left);
    Cell* const cells=state+node.cells;
    double q[11], value=0.;
    for (u32 a=0;a<k;a++) {
        const Edge edge=edges[node.first+a];
        double v=0.;
        if (!edge.kind) {
            const double f=1./(double)edge.twice;
            for (u32 d=0;d<edge.count;d++) v+=reach[(edge.first+d)*(left+right)+slot]*f;
        } else if (precomputed &&
                   precomputed[2*t+(edge.kind==1?0:1)]!=1.e100) {
            v=precomputed[2*t+(edge.kind==1?0:1)];
        } else {
            const bool fold=edge.kind!=1;
            for (u32 j=0;j<theirs;j++) {
                const int result=lookup(scores,node.board,seat ? j*right+hand : hand*right+j);
                if (result==BLOCKED) continue;
                const double mass=own?opp[j]:opp[j]*cells[j*k+a].prob;
                v+=fold ? mass:mass*(double)result;
            }
            if (fold) v*=((edge.kind-2)==seat?0.5:-0.5)*edge.twice;
            else v*=(seat?-0.5:0.5)*edge.twice/(double)edge.count;
        }
        q[a]=v;
        value+=own ? v*cells[hand*k+a].prob : v;
    }
    const double own_weight=weight*r[slot];
    reach[n*(left+right)+slot]=value;
    if (!own || (node.locks!=0xffffffffu && locks[node.locks+hand])) return;
    Cell* const row=cells+hand*k;
    double total=0.;
    for (u32 a=0;a<k;a++) {
        Cell& c=row[a];
        c.sum+=own_weight*c.prob;
        double updated=c.regret+q[a]-value;
        double scale=(q[a]<0.?-q[a]:q[a]);
        double av=value<0.?-value:value;
        if ((updated<0.?-updated:updated)<=1.e-12*(scale>av?scale:av)) updated=0.;
        c.regret=updated*(updated>0.?positive:negative);
        c.prob=c.regret>0.?c.regret:0.;
        total+=c.prob;
    }
    for (u32 a=0;a<k;a++) row[a].prob=total>0.?row[a].prob/total:1./(double)k;
}
