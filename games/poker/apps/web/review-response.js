'use strict';

// A paired comparison changes one decision rule at a time. Keep the same
// two actions on both sides, even when all three menus have different leaders.
(()=>{
  const rules=['base','price','guarded'];
  const labels=['基准','按赔率跟注','收紧跟注范围'];
  const branches=['raise','call','fold','check','none'];
  const chip=x=>Number(x.toFixed(3)).toLocaleString('zh-CN',{maximumFractionDigits:3});
  const signed=x=>(x>=.0005?'+':'')+chip(x);
  const same=(a,b)=>a.action===b.action&&a.to===b.to;
  const equal=(a,b)=>Number.isFinite(a)&&Number.isFinite(b)&&Math.abs(a-b)<=1e-8+1e-12*Math.max(Math.abs(a),Math.abs(b));
  function require(ok){
    if(!ok)throw Error('跟注对照与本题不一致，无法判分。请重试。');
  }
  function build(data,{validEstimates,direction,name}){
    const check=data.response_check,{actions,samples}=data;
    require(check?.method==='paired_call_thresholds'&&check.samples===samples&&check.seed===data.seed&&
      Number.isSafeInteger(samples)&&samples>=8&&Array.isArray(check.profiles)&&check.profiles.length===rules.length);
    const models=check.profiles.map((profile,k)=>{
      require(profile?.rule===rules[k]&&validEstimates(profile.actions)&&profile.actions.length===actions.length);
      profile.actions.forEach((a,i)=>{
        const b=actions[i];
        require(same(a,b)&&equal(a.shift,a.ev-b.ev)&&Number.isFinite(a.shift_se)&&a.shift_se>=0&&
          a.shift_se<=a.se+b.se+1e-6&&a.shift_se+1e-6>=Math.abs(a.se-b.se)&&
          // In a multiway pot the other seats can keep betting after we fold.
          (a.action!=='fold'||a.ev===0&&a.se===0&&a.shift_se===0));
        require(branches.every(r=>Number.isSafeInteger(a.replies?.[r])&&a.replies[r]>=0)&&
          branches.reduce((n,r)=>n+a.replies[r],0)===samples);
        require(profile.actions.every((o,j)=>{
          const d=a.ev-o.ev,[lo,hi]=a.difference_loo[j];
          return (lo<=d||equal(lo,d))&&(hi>=d||equal(hi,d));
        }));
        if(k===0){
          const counts=data.explanation?.responses?.[i]?.branches;
          require(a.ev===b.ev&&a.se===b.se&&a.shift===0&&a.shift_se===0&&
            JSON.stringify(a.difference_se)===JSON.stringify(b.difference_se)&&
            JSON.stringify(a.difference_loo)===JSON.stringify(b.difference_loo)&&
            Array.isArray(counts)&&counts.length===branches.length&&
            branches.every(r=>a.replies[r]===counts.find(v=>v.response===r)?.count));
        }
      });
      return {actions:profile.actions,samples};
    });
    const indexes=actions.map((_,i)=>i).sort((a,b)=>actions[b].ev-actions[a].ev);
    const title=i=>name(actions[i]);
    const edges=(i,j)=>models.map(m=>direction(m,i,j));
    const wins=(i,j)=>edges(i,j).every(v=>v>0);
    const split=(i,j)=>{
      const e=edges(i,j);
      return e.includes(1)&&e.includes(-1);
    };
    const assessment=(i,j)=>{
      const e=edges(i,j);
      const side=e.indexOf(1),other=e.indexOf(-1);
      const rule=['按基准规则','对手按底池赔率跟注时','对手跟得更紧时'];
      if(side>=0&&other>=0)return rule[side]+'，'+title(i)+' 更好。'+rule[other]+'，'+title(j)+' 更好。';
      if(wins(i,j)||wins(j,i))return '三种跟注规则下，'+title(side>=0?i:j)+' 都明显领先。';
      if(models.every(m=>m.actions[i].ev===m.actions[j].ev&&m.actions[i].difference_se[j]===0))
        return '这两项在三组模拟中的收益相同。';
      return '三种规则下，没有一项始终明显领先。';
    };
    function why(i,j){
      // Explain the same two runs used by the verdict. A folded seat does
      // not imply the bettor won, especially with other players all in.
      const bet=[i,j].find(v=>['raise_to','all_in'].includes(actions[v].action));
      if(bet===undefined)return '';
      const signs=edges(i,j);
      const first=signs.findIndex(v=>v!==0);
      const second=signs.findIndex(v=>v===-signs[first]);
      if(first<0||second<0)return '';
      const rate=k=>{
        const r=models[k].actions[bet].replies;
        return Number(((r.call+r.raise)*100/samples).toFixed(1));
      };
      const a=rate(first),b=rate(second);
      if(Math.abs(a-b)<1)return '';
      return title(bet)+' 后，有人跟注或加注的比例从 '+a+'% '+(b>a?'升至':'降至')+' '+b+'%。';
    }
    function verdict(i){
      const rest=indexes.filter(j=>j!==i);
      const better=rest.find(j=>wins(j,i));
      // Prefer the new leader to a runner-up when both reverse the ranking.
      const leaders=models.map(m=>indexes.reduce((a,b)=>m.actions[a].ev>=m.actions[b].ev?a:b));
      const reversal=[...leaders,...rest].find(j=>j!==i&&split(i,j));
      const win=rest.every(j=>wins(i,j));
      const rivals=rest.filter(j=>!wins(i,j));
      const j=better??reversal??rivals[0]??rest[0];
      const status=better!=null?'behind':reversal!=null?'split':win?'ahead':'unclear';
      const heading=({behind:'建议复练',split:'取决于对手怎么跟',ahead:'你的选择领先',unclear:'暂时难分高低'})[status];
      const note=better!=null?title(better)+' 在三种跟注规则下都比你的选择好。':
        win?'三种跟注规则下，你的选择都领先其他候选。':assessment(i,j)+'暂不判分。';
      return {status,heading,note,j,reason:status==='split'?why(i,j):''};
    }
    // A manual price can extend the menu. An existing amount must retain
    // the same deals and responses in every run, irrespective of row index.
    function align(previous){
      for(const [k,m] of models.entries())for(const a of m.actions){
        const b=previous.response_check.profiles[k].actions.find(v=>same(a,v));
        if(b)require(a.ev===b.ev&&a.se===b.se&&a.shift_se===b.shift_se&&
          branches.every(r=>a.replies[r]===b.replies[r]));
      }
    }
    function mount(node,i,j,allowSelect=true){
      if(!node)return;
      const wasOpen=node.querySelector('details')?.open;
      const choice=indexes.filter(v=>v!==i);
      require(choice.includes(j));
      node.innerHTML='<details class="rc-check"><summary>对手改变跟注范围，结果会变吗？</summary>'+
        '<div class="rc-pair"><span>你选的 <b>'+title(i)+'</b></span>'+
        (allowSelect?'<label>对比 <select aria-label="对比行动">'+choice.map(v=>
          '<option value="'+v+'"'+(v===j?' selected':'')+'>'+title(v)+'</option>').join('')+'</select></label>':
          '<span>对比 <b>'+title(j)+'</b></span>')+'</div>'+
        '<div class="rc-body" aria-live="polite"></div>'+
        '<details class="rc-info"><summary>跟注规则与误差</summary>'+
        '<p>三组模拟使用相同的底牌和后续公共牌。基准范围根据本手牌的公开行动估算。按赔率跟注时，门槛为跟注额除以跟注后可争夺的底池。收紧跟注范围时，门槛比基准高 7.5 个百分点，最高为 100%。模拟只调整对手的跟注门槛，你的后续策略和加注规则保持不变。</p>'+
        '<div class="rc-errors"></div><p>样本至少有 128 组、EV 差超过 3 倍配对标准误，且去掉任意一组后领先方不变，才标为明显领先。结果只适用于这三种假设，不能据此判断真实对手的打法或证明策略达到均衡。</p></details></details>';
      if(wasOpen)node.firstElementChild.open=true;
      function render(other){
        const delta=models.map(m=>m.actions[i].ev-m.actions[other].ev);
        const extent=Math.max(.001,...delta.map(Math.abs));
        const rows=models.map((m,k)=>{
          const a=m.actions[i],b=m.actions[other],d=delta[k];
          const side=direction(m,i,other),w=50*Math.abs(d)/extent;
          return '<div class="rc-line" data-rc-rule="'+rules[k]+'"><span>'+labels[k]+'</span>'+
            '<span>'+chip(a.ev)+'</span><span>'+chip(b.ev)+'</span>'+
            '<b class="'+(side>0?'rc-plus':side<0?'rc-minus':'')+'">'+signed(d)+'</b>'+
            '<div aria-hidden="true"><i style="left:'+(d<0?50-w:50)+'%;width:'+w+'%"></i></div></div>';
        });
        const interactive=data.position.seats.some((s,n)=>n!==data.position.actor&&s.state==='active');
        const observed=['raise_to','all_in'].includes(actions[i].action)?i:other;
        const wager=['raise_to','all_in'].includes(actions[observed].action);
        const pct=v=>Number((100*v/samples).toFixed(1))+'%';
        const continued=models.map(m=>m.actions[observed].replies).map(r=>pct(r.call+r.raise));
        const description=allowSelect&&other!==j?'<p>'+assessment(i,other)+'</p>':'';
        node.querySelector('.rc-body').innerHTML=description+
          '<div class="rc-line rc-head"><span>跟注规则</span><span>你的 EV</span><span>对比 EV</span><span>EV 差</span></div>'+
          rows.join('')+'<small>单位为筹码，正数表示你选的行动收益更高。颜色仅标出明显差距。</small>'+
          (!interactive?'<p>没有对手能继续行动，改变跟注门槛不会影响结果。</p>':
            wager?'<p>'+title(observed)+' 后，本街有人跟注或加注的比例依次为 '+continued.join('、')+'。</p>':'');
        node.querySelector('.rc-errors').innerHTML='<p>两项 EV 差的配对标准误依次为 '+
          models.map(m=>chip(m.actions[i].difference_se[other])).join('、')+' 筹码。</p>'+
          '<p>你的选择相对基准的 EV 变化'+models.slice(1).map((m,k)=>{
            const a=m.actions[i];return '在'+labels[k+1]+'时为 '+signed(a.shift)+'（配对标准误 '+chip(a.shift_se)+'）';
          }).join('，')+'。</p>';
      }
      const selector=node.querySelector('select');
      if(selector)selector.onchange=()=>render(Number(selector.value));
      render(j);
    }
    return {wins,split,assessment,verdict,mount,align};
  }
  window.reviewResponse={build};
})();
