'use strict';

// An offline decision from a completed hand. The server replays the prefix
// from the forced bets. Neither later cards nor a table ticket are needed.
(()=>{
  let active=null;
  const seeds=new WeakMap();
  const chips=v=>Number(v.toFixed(3)).toLocaleString('zh-CN',{maximumFractionDigits:3});
  const validChip=n=>Number.isSafeInteger(n)&&n>=0;
  const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
  const percent=x=>x>0&&x<.0001?'&lt;0.01%':x<1&&x>.9999?'&gt;99.99%':Number((100*x).toFixed(2))+'%';
  const rate=x=>Number.isFinite(x)&&x>=0&&x<=1;
  const equal=(x,y)=>Math.abs(x-y)<1e-8;
  const matches=(a,b)=>a.action===b.action&&a.to===b.to;
  const holding=cards=>cards.map(c=>'<span class="ri-code ri-'+c[1]+'">'+
    (c[0]==='T'?'10':c[0])+'♠♥♦♣'['shdc'.indexOf(c[1])]+'</span>').join('');
  const sampleCount=(n,target)=>fmt(n)+(n<target?' / '+fmt(target):'')+' 组';
  const serviceError=e=>e instanceof TypeError?'未能连接服务，请检查网络。':e.message;
  function current(state){
    if(active!==state)return false;
    if(window.riverAccount?.canStudy!==false&&window.riverAccount?.username===state.owner)return true;
    clear();
    el('review').innerHTML='<p role="alert">当前账号已切换，请重新打开牌谱。</p>';
    return false;
  }
  const ranks='AKQJT98765432';
  const classes=[...ranks].flatMap((a,i)=>[...ranks].map((b,j)=>i===j?a+b:i<j?a+b+'s':b+a+'o'));
  function validEstimates(rows){
    return Array.isArray(rows)&&rows.length>=2&&rows.every((a,i)=>
      Number.isFinite(a?.ev)&&Number.isFinite(a.se)&&a.se>=0&&
      Array.isArray(a.difference_se)&&a.difference_se.length===rows.length&&
      a.difference_se.every((x,j)=>Number.isFinite(x)&&x>=0&&equal(x,rows[j]?.difference_se?.[i]))&&
      a.difference_se[i]===0&&Array.isArray(a.difference_loo)&&a.difference_loo.length===rows.length&&
      a.difference_loo.every((pair,j)=>Array.isArray(pair)&&pair.length===2&&pair.every(Number.isFinite)&&
        pair[0]<=pair[1]&&equal(pair[0],-rows[j]?.difference_loo?.[i]?.[1])&&
        equal(pair[1],-rows[j]?.difference_loo?.[i]?.[0]))&&a.difference_loo[i].every(x=>x===0));
  }
  // Covering wagers retain the recorded chip amounts on both API axes,
  // but only one member of the group carries probability mass. Never
  // infer a group from equal or rounded EVs on a legacy server.
  function representatives(model,position){
    const a=model.actions,ids=a.map((_,i)=>i),reps=model.representative_indices;
    if(reps===undefined)return ids;
    if(!Array.isArray(reps)||reps.length!==a.length)return null;
    const cover=Math.max(0,...position.seats.filter((s,i)=>i!==position.actor&&s.state==='active').map(s=>s.bet+s.stack));
    const covers=i=>a[i].action==='raise_to'&&a[i].to>=cover;
    const jam=a.findIndex(x=>x.action==='all_in');
    const root=jam>=0?jam:ids.filter(covers).sort((i,j)=>a[j].to-a[i].to)[0];
    return ids.every(i=>{
      const j=reps[i];
      if(j!==(covers(i)?root:i))return false;
      if(i===j)return true;
      const x=a[i],y=a[j];
      return x.frequency===0&&x.ev===y.ev&&x.se===y.se&&x.all_fold_frequency===y.all_fold_frequency&&
        same(x.difference_se,y.difference_se)&&same(x.difference_loo,y.difference_loo);
    })?reps:null;
  }
  // Show each frequency once. Keep the action labels and the actual
  // choices together even when both amounts belong to the same group.
  function groupLabel(model,i,name,mine,prior,top=false){
    const mark=j=>[j===mine?'你选的':'',j===prior?'原行动':''].filter(Boolean).join(' · ');
    const others=model.aliases[i],tags=[top?'最高':'',mark(i),others.length?'合并频率':''].filter(Boolean);
    return name(model.actions[i])+(tags.length?'<small>'+tags.join(' · ')+'</small>':'')+
      others.map(j=>'<small data-rr-equivalent="'+model.actions[j].to+'">等效 '+name(model.actions[j])+
        (mark(j)?' · '+mark(j):'')+'</small>').join('');
  }
  // Frequencies describe only this hand and the exact trained menu. Do not
  // attach them to estimates from the ordinary rollout, even on failure.
  function strategy(result,hole,seed,count,trainingSeed=seed){
    const model=result.adaptive;
    if('adaptive_error' in result||model?.method!=='preflop_mccfr'||model.seed!==seed||
       model.training_seed!==trainingSeed||model.samples!==count||!validChip(model.train_samples)||!model.train_samples||
       !validEstimates(model.actions)||model.actions.length!==result.actions.length||
       !Array.isArray(model.table)||model.table.length!==169)return null;
    const reps=representatives(model,result.position);
    if(!reps)return null;
    const aliases=reps.map(()=>[]);
    reps.forEach((j,i)=>{if(i!==j)aliases[j].push(i);});
    const [a,b]=[...hole].sort((x,y)=>ranks.indexOf(x[0])-ranks.indexOf(y[0]));
    const key=a[0]+b[0]+(a[0]===b[0]?'':a[1]===b[1]?'s':'o');
    const table=new Map(model.table.map(t=>[t?.class,t]));
    if(table.size!==169||classes.some(k=>!table.has(k))||model.table.some(t=>!validChip(t?.visits)||!Array.isArray(t.frequencies)||
       t.frequencies.length!==(t.visits?model.actions.length:0)||!t.frequencies.every((v,i)=>rate(v)&&(i===reps[i]||v===0))||
       t.visits&&!equal(t.frequencies.reduce((s,f)=>s+f,0),1))||
       model.table.reduce((s,t)=>s+t.visits,0)!==model.train_samples)return null;
    const row=table.get(key);
    if(!validChip(row?.visits)||!row.visits||row.visits>model.train_samples||
       !Array.isArray(row.frequencies)||row.frequencies.length!==model.actions.length||
       !model.actions.every((x,i)=>matches(x,result.actions[i])&&rate(x.frequency)&&rate(row.frequencies[i])&&rate(x.all_fold_frequency)&&
          equal(x.frequency,row.frequencies[i])&&(x.action!=='fold'||(x.ev===0&&x.all_fold_frequency===0)))||
       !equal(model.actions.reduce((sum,x)=>sum+x.frequency,0),1))return null;
    return {actions:model.actions,reps,aliases,samples:model.samples,visits:row.visits,key,table,trainSamples:model.train_samples};
  }
  // Compare exactly the same two actions in each model or fit. A change
  // in the largest point estimate alone is not evidence of a reversal.
  function edge(samples,delta,se,[low,high]){
    if(samples<128||Math.abs(delta)<=3*se)return 0;
    return delta>0&&low>0?1:delta<0&&high<0?-1:0;
  }
  function direction({actions,samples},i,j){
    const a=actions[i];
    return edge(samples,a.ev-actions[j].ev,a.difference_se[j],a.difference_loo[j]);
  }
  function jamEvidence(check,baseline,fold){
    const {samples,difference_se:se,difference_loo:bounds}=check;
    const delta=check.ev-baseline;
    if(fold&&baseline!==0)return null;
    if(se===undefined&&bounds===undefined){
      // Legacy server. Only fold is deterministic, and deleting one
      // observation cannot move its contrast by more than one SE.
      return fold?{se:check.se,side:edge(samples,delta,check.se,[delta-check.se,delta+check.se])}:
        {se:null,side:0};
    }
    if(!Number.isFinite(se)||se<0||!Array.isArray(bounds)||bounds.length!==2||
       !bounds.every(Number.isFinite)||bounds[0]>bounds[1]||
       (fold&&!equal(check.se,se)))return null;
    return {se,side:edge(samples,delta,se,bounds)};
  }
  function rank(model,groups=model.reps){
    const {actions,reps}=model;
    const order=actions.map((_,i)=>i).filter(i=>!reps||reps[i]===i).sort((a,b)=>actions[b].ev-actions[a].ev);
    const first=order[0],best=actions[first];
    const gap=i=>best.ev-actions[i].ev;
    const notice=i=>direction(model,first,i)>0;
    return {order,first,best,gap,notice,decisive:order.slice(1).every(i=>groups&&groups[first]===groups[i]||notice(i))};
  }
  // A different public menu order also changes the indices in the paired
  // error matrices. Keep the matrices in their native order for each run.
  function align(initial,run,redraw){
    if(!run||run.key!==initial.key||run.trainSamples!==initial.trainSamples)
      throw Error('没有找到与这手牌匹配的训练结果。');
    const indices=initial.actions.map(a=>run.actions.findIndex(b=>matches(a,b)));
    if(indices.length!==run.actions.length||indices.includes(-1)||
      indices.some((j,i)=>run.reps[j]!==indices[initial.reps[i]]))
      throw Error('候选行动或金额改变，无法合并比较。');
    if(redraw)for(const [key,row] of initial.table){
      const other=run.table.get(key);
      if(other?.visits!==row.visits||row.frequencies.some((v,i)=>!equal(v,other.frequencies[indices[i]])))
        throw Error('重新发牌时，训练策略也发生了变化，无法单独评估发牌的影响。');
    }
    return {ranked:rank(run),rows:indices.map(i=>run.actions[i]),
      compare:(i,j)=>direction(run,indices[i],indices[j])};
  }
  function stabilityReport(runs,mine,prior,name,initial){
    const {order}=runs[0].ranked;
    const tops=[...new Set(runs.map(r=>r.rows.indexOf(r.ranked.best)))];
    const unclear=runs.some(r=>!r.ranked.decisive);
    const distinct=initial.reps[mine]!==initial.reps[prior];
    const reversed=(i,j)=>runs.some(r=>r.compare(i,j)>0)&&runs.some(r=>r.compare(i,j)<0);
    const pair=tops.flatMap((i,k)=>tops.slice(k+1).map(j=>[i,j])).find(([i,j])=>reversed(i,j));
    const changed=tops.length>1?'最高 EV 行动有变化。':'';
    const warning=pair?changed+name(initial.actions[pair[0]])+'和'+name(initial.actions[pair[1]])+'在不同批次各有明显领先。':
      distinct&&reversed(mine,prior)?changed+'你的选择与原行动在不同批次各有明显领先。':
      changed?changed+'差距未能证实优势反转。':
      unclear?'至少一次估值中，最高项与其他行动难分高低。':
      distinct&&runs.some(r=>!r.compare(mine,prior))?'你的选择与原行动的差距尚不明确。':'';
    const rows=order.map(i=>{
      const a=runs[0].rows[i],training=runs.slice(0,3).map(r=>r.rows[i]);
      const freq=training.map(v=>v.frequency);
      const mean=training.reduce((sum,v)=>sum+v.ev,0)/training.length;
      return `<tr data-stable-action="${a.action}" data-total="${a.to}"${i===initial.reps[mine]?' class="selected"':''}>
        <th scope="row">${groupLabel(initial,i,name,mine,prior)}</th>
        <td><span>${percent(Math.min(...freq))}</span>–<span>${percent(Math.max(...freq))}</span></td>
        <td>${chips(mean)}</td><td>${chips(a.ev)}</td><td>${chips(runs[3].rows[i].ev)}</td></tr>`;
    }).join('');
    const html=`<table aria-label="稳定性复核"><thead><tr><th>行动</th><th>频率范围</th>
      <th>同牌<br>平均 EV</th><th>原 EV</th><th>换牌 EV</th></tr></thead><tbody>${rows}</tbody></table>
      <small>前三次训练用同一批牌评估，表中列出频率范围和平均 EV。最后两列对比首次策略在两批牌上的 EV，单位为筹码。基础模拟和全压复核仍显示首次结果。</small>`;
    return {warning,html};
  }
  function wireStability({panel,state,initial,query,read,mine,prior,name,progress}){
    const btn=panel.querySelector('[data-stability]');
    const budgets=panel.querySelectorAll('[data-more],[data-complete],[data-rr-robust],[data-rr-branches]');
    const box=panel.querySelector('#rr-stability'),status=box.querySelector('[role=status]');
    // The three validated checks belong to one answer at one sample size.
    // An interrupted request never advances the index or draws a new seed.
    const runs=progress.runs??=[align(initial,initial,false)];
    let running=null;
    function show(open){
      progress.open=open;
      box.hidden=!open;
      btn.setAttribute('aria-expanded',String(open));
      btn.textContent=running?'取消复核':progress.done?(open?'收起复核':'稳定性复核'):
        progress.plan?'继续复核 · '+(runs.length-1)+'/3':'稳定性复核';
    }
    function report(){
      const [first,redrawn,fit1,fit2]=runs;
      const {html,warning}=stabilityReport([first,fit1,fit2,redrawn],mine,prior,name,initial);
      status.textContent='仅复核自我对弈。'+(warning?warning+'暂不判分。':
        name(initial.actions[first.ranked.first])+'在四次估值中都明显领先。换一种模型，结论可能不同。');
      status.classList.toggle('rr-warning',!!warning);
      box.querySelector('.rr-stats').innerHTML=html;
      panel.querySelector('.rr-title small').textContent='首次估值 · '+fmt(initial.samples)+' 组';
      if(warning&&panel.querySelector('.rr-row.leading')){
        panel.querySelector('.rr-row.leading').classList.remove('leading');
        panel.querySelector('.rr-title strong').textContent='复核后暂不判分';
        panel.querySelector('.rr-feedback').textContent=status.textContent;
      }
      progress.done=true;
    }
    if(progress.done)report();
    else if(progress.plan)status.textContent='上次已完成 '+(runs.length-1)+'/3，继续复核可接着计算。';
    show(!!progress.open);
    btn.onclick=async()=>{
      if(!current(state)||!btn.isConnected)return;
      if(running){running.abort();return;}
      if(state.controller)return;
      if(progress.done){show(box.hidden);return;}
      const controller=new AbortController();
      state.controller=running=controller;
      const live=()=>current(state)&&state.controller===controller&&btn.isConnected;
      panel.querySelector('[data-review-error]').hidden=true;
      budgets.forEach(b=>b.disabled=true);
      show(true);
      let timeout=false;
      try{
        if(!progress.plan){
          const {seed}=query,distinct=new Set([seed]);
          for(let i=0;i<16&&distinct.size<4;i++)distinct.add(crypto.getRandomValues(new Uint32Array(1))[0]);
          if(distinct.size!==4)throw Error('未能生成独立种子。');
          const [,t1,t2,fresh]=distinct;
          progress.plan=[[fresh,seed],[seed,t1],[seed,t2]];
        }
        while(runs.length<=3){
          const [deals,training]=progress.plan[runs.length-1],redraw=deals!==query.seed;
          status.textContent=runs.length+' / 3 · '+(redraw?'固定首次策略，重新发牌…':'保持发牌不变，重新训练…');
          const timer=setTimeout(()=>{timeout=true;controller.abort();},40000);
          try{
            const result=await read({...query,seed:deals,training_seed:training},controller);
            if(!live())return;
            controller.signal.throwIfAborted();
            runs.push(align(initial,strategy(result,query.hole,deals,query.max_samples,training),redraw));
          }finally{clearTimeout(timer);}
        }
        report();
      }catch(err){
        if(!live())return;
        status.textContent=(timeout?'复核超时。':controller.signal.aborted?'已取消复核。':serviceError(err))+
          '已保留原估值'+(runs.length>1?'和已完成的 '+(runs.length-1)+' 步':'')+'。';
      }finally{
        if(live()){
          state.controller=running=null;
          budgets.forEach(b=>b.disabled=false);
          show(true);
        }
      }
    };
  }
  // Keep the signed contrast within a single fit. The two sets are paired
  // by seed, so their six rows are not six independent training replications.
  function branchReport({m,rows,actions,ids,own,old,prices,scores,choice,label,value,sign}){
    const repeated=own===old;
    const groups=[scores.slice(0,3),scores.slice(3)];
    const models=['原模型','扩展模型'];
    const counts=groups.map(group=>[1,0,-1].map(side=>group.filter(a=>a.side===side).length));
    const more=counts[0][0]+counts[1][0],less=counts[0][2]+counts[1][2];
    const flip=groups[0].some((s,i)=>s.side*groups[1][i].side<0);
    const headline=repeated?
      (more?'所选行动在 '+more+' 份策略下明显落后':'六份策略中都没有明显落后'):
      flip?'用同一批牌对比时，两种模型对哪种行动更好得出了相反结论':
      more===6?'两种模型都支持改选':less===6?'两种模型都支持原行动':
      more&&less?'不同训练下，改选有时更好，有时更差':
      more||less?(more||less)+' 份策略支持'+(more?'改选':'原行动')+'，其余难区分':'原行动和重练选择难分高低';
    const prior=m.baseline_validated_max_regret,now=m.validated_max_regret;
    const comparison=value(prior)===value(now)?'两套方案的最大差距接近':
      now<prior?'新方案的最大差距缩小':'新方案的最大差距反而扩大';
    const mix=prices.map(i=>'<span data-branch-weight="'+i+'">'+label(i)+' '+percent(m.strategy[i])+'</span>').join(' · ');
    const jam=actions.findIndex(a=>a.action==='all_in');
    const affected=rows.filter(a=>a.response_counts[jam].untrained>0).length;
    const title=i=>(i<3?'原模型':'扩展模型')+' '+(i%3+1);
    const swap=repeated?'最高−所选':'重练−原行动';
    return '<strong data-branch-verdict>'+headline+'</strong><p>'+choice+'</p>'+
      '<table aria-label="两种模型的比较次数"><thead><tr><th>应对训练</th>'+
      (repeated?'<th>明显落后</th><th>未明显落后</th>':'<th>重练更高</th><th>难区分</th><th>原行动更高</th>')+
      '</tr></thead><tbody>'+counts.map((group,k)=>'<tr data-branch-count="'+k+'"><th scope="row">'+models[k]+'</th>'+
        group.slice(0,repeated?2:3).map(n=>'<td>'+n+'</td>').join('')+'</tr>').join('')+'</tbody></table>'+
      '<p class="rr-disclosure">每种模型训练三次。只有差值超过三倍配对标准误，才计为明显。'+
      (affected?'有 '+affected+' 份策略在全压后遇到未训练的应对。':'')+'</p>'+
      '<div class="rr-model-result"><b>'+comparison+'</b>'+
        '<div>原方案 <b data-branch-before>'+value(prior)+' BB</b> → 新方案 <b data-branch-after>'+value(now)+' BB</b></div>'+
        '<div>新方案 · '+mix+'</div></div>'+
      '<details><summary>六次验证的 EV 差与全压应对训练</summary>'+
      '<table aria-label="各次验证收益与配对标准误"><thead><tr><th>训练</th><th>估值最高</th><th>'+swap+'</th><th>标准误</th></tr></thead>'+
      '<tbody>'+scores.map((r,i)=>'<tr data-branch-row="'+i+'"><th scope="row">'+title(i)+'</th><td>'+r.top+
        '</td><td>'+sign(r.gap)+'</td><td>'+value(r.se)+'</td></tr>').join('')+'</tbody></table>'+
      '<p>单位为 BB。比较两种应对模型时，同编号两行使用相同的训练种子和验证牌。'+
      (repeated?'重练时的选择与原行动相同或等效。每行显示最高 EV 与所选行动 EV 的差值。':'正值表示重练时的选择收益更高，负值表示原行动收益更高。')+'</p>'+
      '<table aria-label="全压后缺少训练记录的行动次数"><thead><tr><th>组别</th><th>原模型</th><th>扩展模型</th></tr></thead>'+
      '<tbody>'+groups[0].map((_,k)=>'<tr><th scope="row">'+(k+1)+'</th>'+[k,k+3].map(i=>{
        const c=rows[i].response_counts[jam];
        return '<td data-branch-coverage="'+i+'">'+fmt(c.untrained)+' / '+fmt(c.decisions)+'</td>';
      }).join('')+'</tr>').join('')+'</tbody></table>'+
      '<p>表中显示全压后缺少训练记录的翻前决策次数和翻前决策总次数。扩展模型对每组牌都训练一次全压后的应对。两种模型的估值可能不同，无法据此判断哪种更接近实战。</p>'+
      '<p>每份策略先用 32,768 组牌确定行动频率，再用 131,072 组新牌验证。原方案依据前三份策略确定频率，新方案依据全部六份。两套方案都取六次验证中与最高 EV 的最大差距。比较结果不影响成绩，也不能证明策略达到均衡。</p></details>';
  }

  // Offline comparison keeps the original action as the reference even
  // when neither action is the best, and never changes the practice grade.
  function wireRefits({panel,state,initial,query,read,mine,prior,name,progress}){
    const button=panel.querySelector('[data-rr-robust]'),box=panel.querySelector('#rr-robust');
    const status=box.querySelector('[role=status]'),body=box.querySelector('.rr-refit-body');
    const switcher=box.querySelector('.rr-model'),branch=box.querySelector('[data-rr-branches]');
    const alternate=box.querySelector('#rr-branches');
    const budgets=panel.querySelectorAll('[data-more],[data-complete],[data-stability]');
    const bb=query.bb;
    let running;
    const show=open=>{
      progress.refitOpen=open;
      box.hidden=!open;
      button.setAttribute('aria-expanded',String(open));
      const checking=!!(running&&progress.refit);
      button.disabled=checking;
      button.textContent=running&&!checking?'停止等待':progress.refit?(open?'收起对比':'查看策略对比'):'换策略再算';
      switcher.hidden=!progress.canCheck;
      if(progress.canCheck){
        const deep=!!progress.branchOpen;
        branch.textContent=checking?'停止等待':deep?'回到三次对比':progress.branch?'查看模型对比':'换应对模型';
        branch.setAttribute('aria-pressed',String(deep));
        switcher.querySelector('small').textContent=deep?'同一手牌 · 两种应对训练':'加入全压应对训练后，结论有变化吗？';
        body.hidden=deep;
        alternate.hidden=!deep;
      }
    };
    function compare(result,check){
      const extra=strategy(result,query.hole,query.seed,256);
      align(initial,extra,true);
      const m=check?result.branch_check:result.robust,rows=m?.profiles,actions=extra.actions;
      const index=a=>actions.findIndex(b=>matches(a,b));
      const ids=extra.reps.map((r,i)=>r===i?i:-1).filter(i=>i>=0);
      const own=extra.reps[index(initial.actions[mine])],old=extra.reps[index(initial.actions[prior])];
      const near=(a,b)=>Math.abs(a-b)<1e-7*Math.max(1,Math.abs(a),Math.abs(b));
      const vector=(v,test)=>Array.isArray(v)&&v.length===actions.length&&v.every(test);
      const err=x=>Number.isFinite(x)&&x>=0;
      const expectation=v=>m.strategy.reduce((s,w,i)=>s+w*v[i],0);
      if(m?.method!==(check?'preflop_branch_minimax':'preflop_minimax_regret')||m.seed!==query.seed||m.training_seed!==query.seed||
          m.selection_samples!==32768||m.validation_samples!==131072||!same(m.representative_indices,extra.reps)||
          !vector(m.strategy,(w,i)=>rate(w)&&(!w||extra.reps[i]===i))||!equal(m.strategy.reduce((a,b)=>a+b,0),1)||
          !Array.isArray(rows)||rows.length!==(check?6:3)||rows[0].seed!==query.seed||rows[0].training_seed!==query.seed||
          !['training_seed','seed'].every(key=>rows.every(a=>validChip(a[key]))&&new Set(rows.map(a=>a[key])).size===3)||
          !vector(rows[0].frequencies,(x,i)=>equal(x,actions[i].frequency))||
          !rows.every(a=>vector(a.ev,Number.isFinite)&&vector(a.se,err)&&vector(a.vs_strategy_se,err)&&
            vector(a.frequencies,(w,i)=>rate(w)&&(!w||extra.reps[i]===i))&&equal(a.frequencies.reduce((x,y)=>x+y,0),1)&&
            vector(a.selection_ev,Number.isFinite)&&vector(a.selection_se,err)&&
            vector(a.response_counts,x=>x&&validChip(x.untrained)&&validChip(x.decisions)&&x.untrained<=x.decisions)&&
            vector(a.difference_se,(v,i)=>vector(v,(x,j)=>err(x)&&near(x,a.difference_se[j]?.[i]))&&v[i]===0)&&
            near(a.strategy_ev,expectation(a.ev)))||
          !err(m.validated_max_regret)||!near(m.validated_max_regret,Math.max(...rows.map(a=>Math.max(...a.ev)-a.strategy_ev))))
        throw Error('对比数据与原牌谱不符，请重试。');
      const move=i=>name(initial.actions[i]),label=i=>i===own?move(mine):i===old?move(prior):name(actions[i]);
      const value=x=>(x/bb).toFixed(3).replace(/^-0\.000$/,'0.000');
      const sign=x=>(Number(value(x))>0?'+':'')+value(x);
      const scores=rows.map(a=>{
        const high=Math.max(...ids.map(i=>a.ev[i]));
        const leaders=ids.filter(i=>a.ev[i]===high);
        const i=own===old?leaders[0]:own;
        const gap=a.ev[i]-a.ev[old],se=a.difference_se[i][old];
        return {top:leaders.map(label).join('、'),gap,se,side:Math.abs(gap)>3*se?Math.sign(gap):0,ownLoss:high-a.ev[own]};
      });
      const plus=scores.filter(a=>a.side===1).length,minus=scores.filter(a=>a.side===-1).length;
      const verdict=own===old?(plus?'有 '+plus+' 次明显落后于最高项':'三次都没有明显落后'):
        plus&&minus?'改变后续打法后，两种选择的 EV 排名对调':
        plus===3?'重练三次都明显好于原行动':minus===3?'原行动三次都明显更好':
        '重练比原行动明显更好 '+plus+' 次，更差 '+minus+' 次';
      const choice=own===old?move(mine)+(mine===prior?' · 与原行动一致':' · 与原行动等效'):
        '原行动 '+move(prior)+' → 重练 '+move(mine);
      const prices=ids.filter(i=>m.strategy[i]>0).sort((i,j)=>m.strategy[j]-m.strategy[i]);
      if(check){
        // The same three fitting and evaluation seeds are reused across
        // models. The six-policy mix changes strategy_ev and vs_strategy_se,
        // but not the three original action EVs or paired errors.
        const source=progress.reference,keys=['seed','training_seed','frequencies','selection_ev','selection_se',
          'ev','se','difference_se','response_counts'];
        const regret=(p,field)=>Math.max(...rows.map(r=>{
          const ev=r[field];
          return Math.max(...ev)-ev.reduce((sum,v,i)=>sum+v*p[i],0);
        }));
        if(!same(source.menu,actions.map(a=>[a.action,a.to]))||!same(source.strategy,result.robust?.strategy)||
            ![m.baseline_max_regret,m.baseline_validated_max_regret,m.max_regret,m.lower_bound].every(err)||
            !Array.isArray(m.model_weights)||m.model_weights.length!==rows.length||!m.model_weights.every(rate)||
            !equal(m.model_weights.reduce((x,y)=>x+y,0),1)||
            !source.rows.every((r,i)=>keys.every(k=>same(r[k],rows[i][k])&&same(r[k],result.robust.profiles?.[i]?.[k]))&&
              rows[i+3].seed===r.seed&&rows[i+3].training_seed===r.training_seed)||
            !near(m.baseline_max_regret,regret(source.strategy,'selection_ev'))||
            !near(m.baseline_validated_max_regret,regret(source.strategy,'ev'))||
            !near(m.max_regret,regret(m.strategy,'selection_ev'))||!near(m.lower_bound,m.max_regret))
          throw Error('对照的训练、发牌或收益与上次不符，请重试。');
        return branchReport({m,rows,actions,own,old,prices,scores,choice,label,value,sign});
      }
      progress.canCheck=actions.some(a=>a.action==='all_in')&&
        result.position.seats.filter((s,i)=>i!==query.viewer&&s.state==='active'&&s.stack>0).length>=2;
      if(progress.canCheck)progress.reference={menu:actions.map(a=>[a.action,a.to]),strategy:m.strategy,rows};
      const mix=prices.map(i=>'<span data-rr-weight="'+i+'">'+label(i)+' '+percent(m.strategy[i])+'</span>').join(' · ');
      const worst=Math.max(...scores.map(a=>a.ownLoss));
      const comparison=value(m.validated_max_regret)===value(worst)?'与重练选择相同或接近':
        m.validated_max_regret<worst?'验证时最大差距缩小':'验证时最大差距反而扩大';
      const affected=rows.filter(f=>ids.some(i=>f.response_counts[i].untrained>0)).length;
      return '<strong>'+verdict+'</strong><p>'+choice+' · 单位 BB</p>'+
        (affected?'<p>'+affected+' 份策略在验证时遇到了未经训练的应对，使用起始策略估计，可能影响 EV。</p>':'')+
        '<div class="rr-profile"><span>训练</span><span>估值最高</span><span>'+(own===old?'高出所选':'重练−原行动')+'</span><span>标准误</span></div>'+
        scores.map((a,k)=>'<div class="rr-profile" data-rr-profile="'+k+'"><span>'+['首次','重训一','重训二'][k]+
          '</span><span>'+a.top+'</span><b>'+sign(a.gap)+'</b><span>'+value(a.se)+'</span></div>').join('')+
        '<p>降低最大 EV 差的混合策略</p><strong>'+mix+'</strong>'+
        '<p>三次验证中，重练选择与最高 EV 的最大差距为 '+value(worst)+
        ' BB，混合策略为 '+value(m.validated_max_regret)+' BB。'+comparison+'。</p>'+
        '<details><summary>如何比较</summary>局面、抽水和金额保持不变。三次训练各用 32,768 组牌，共同确定一套行动频率，再各用 131,072 组新牌验证。每行 EV 差超过三倍配对标准误才算明显。结果只比较当前行动，不影响成绩，也不能证明策略达到均衡。</details>';
    }
    if(progress.refit)body.innerHTML=progress.refit;
    if(progress.branch)alternate.innerHTML=progress.branch;
    show(!!progress.refitOpen);
    button.onclick=()=>request(false);
    branch.onclick=()=>request(true);
    async function request(check){
      if(!current(state)||!button.isConnected)return;
      if(running){running.abort();return;}
      if(state.controller)return;
      if(check){
        if(!progress.canCheck)return;
        if(progress.branch){progress.branchOpen=!progress.branchOpen;show(true);return;}
      }else if(progress.refit){show(box.hidden);return;}
      const controller=running=state.controller=new AbortController();
      const live=()=>current(state)&&state.controller===controller&&button.isConnected;
      let timedOut=false;
      const timer=setTimeout(()=>{timedOut=true;controller.abort();},120000);
      budgets.forEach(b=>b.disabled=true);
      status.textContent=check?'正在用相同的牌重新训练全压应对，对比六份策略…':'正在尝试两种后续打法，用新牌对比三份策略…';
      show(true);
      try{
        const result=await read({...query,robust:true,stress:false,explain:false,max_samples:256,budget_ms:2000,
          ...(check?{branch_check:true}:{})},controller);
        if(!live())return;
        controller.signal.throwIfAborted();
        const html=compare(result,check);
        if(check){
          progress.branch=alternate.innerHTML=html;
          progress.branchOpen=true;
        }else progress.refit=body.innerHTML=html;
        status.textContent='';
      }catch(e){
        if(live())status.textContent=(timedOut?'对比超时。':controller.signal.aborted?'已停止等待。':serviceError(e))+
          (check?'已保留原三次结果，可重试。':'已保留原估值，可重试。');
      }finally{
        clearTimeout(timer);
        if(live()){
          state.controller=running=null;
          budgets.forEach(b=>b.disabled=false);
          show(true);
        }
      }
    }
  }
  // A second request can evaluate the entire matrix. Verify the public
  // decision, menu and fitted frequencies before using any class EV.
  async function evaluateRange(context,trained,controller){
    if(trained.range)return trained.range;
    const n=1024;
    const q={...context.query,explain:false,adaptive:true,stress:false,max_samples:256,
      budget_ms:2000,range_samples:n};
    const r=await context.read(q,controller);
    const extra=strategy(r,q.hole,q.seed,q.max_samples);
    const m=r.range_eval;
    if(!extra||extra.key!==trained.key||extra.actions.length!==trained.actions.length||
      !trained.actions.every((a,i)=>matches(a,extra.actions[i]))||m?.method!=='preflop_range'||
      !same(trained.reps,extra.reps)||!same(m.representative_indices,r.adaptive.representative_indices)||
      m.training_seed!==q.seed||m.seed!==q.seed||m.samples_per_class!==n||m.train_samples!==trained.trainSamples||
      m.table?.length!==169||!Number.isFinite(m.mix_ev))throw Error('范围与本题的行动或训练设置不同。');
    const rows=new Map(m.table.map(row=>[row.class,row]));
    const width=extra.actions.length;
    for(const [k,t] of trained.table){
      const row=rows.get(k);
      if(!row||!rate(row.reach)||!Number.isFinite(row.mix_ev)||!Number.isFinite(row.mix_se)||row.mix_se<0||
        ![row.frequencies,row.ev,row.se,row.difference_se].every(values=>Array.isArray(values)&&values.length===width)||
        !row.frequencies.every((v,i)=>rate(v)&&equal(v,t.frequencies[i])&&equal(v,extra.table.get(k).frequencies[i]))||
        !row.ev.every(Number.isFinite)||!row.se.every(se=>Number.isFinite(se)&&se>=0)||
        !row.difference_se.every((line,i)=>Array.isArray(line)&&line.length===width&&line[i]===0&&
          line.every((v,j)=>Number.isFinite(v)&&v>=0&&equal(v,row.difference_se[j]?.[i])))||
        trained.reps.some((j,i)=>i!==j&&(row.ev[i]!==row.ev[j]||row.se[i]!==row.se[j]||
          !same(row.difference_se[i],row.difference_se[j])))||
        !equal(row.frequencies.reduce((sum,p,i)=>sum+p*row.ev[i],0)/q.bb,row.mix_ev/q.bb))
        throw Error('范围估值不完整，请重算。');
    }
    if(!equal(m.table.reduce((sum,row)=>sum+row.reach,0),1))throw Error('到达率不完整，请重算。');
    return trained.range={rows,n,mix:m.mix_ev};
  }
  function openRange(h,trained,name,mine,prior,context){
    const {table,actions,key}=trained;
    const sizes=actions.filter(a=>a.action==='raise_to').map(a=>a.to).sort((a,b)=>a-b);
    // Preserve server indices for EV and frequency columns, even when
    // the player added a size in the middle of the regular menu.
    const menu=actions.map((_,i)=>i).filter(i=>trained.reps[i]===i);
    const groupName=i=>name(actions[i])+(trained.aliases[i].length?'（合并）':'');
    const priority=a=>a.action==='all_in'?Infinity:a.action==='raise_to'?a.to:a.action==='fold'?-1:0;
    menu.sort((i,j)=>priority(actions[i])-priority(actions[j]));
    const display=render=>menu.map(i=>render(actions[i],i)).join('');
    const raises=['#a35c28','#ac4343','#734982','#857224','#27706f','#774437','#43654a'];
    const colors=actions.map(a=>a.action==='fold'?'#27567e':a.action==='all_in'?'#87324c':
      a.action==='raise_to'?raises[sizes.indexOf(a.to)%raises.length]:'#18705c');
    const swatch=i=>`<i style="background:${colors[i]}"></i>`;
    const box=document.createElement('dialog');
    box.id='rr-range';
    box.setAttribute('aria-labelledby','rr-range-title');
    const pocket=h.seats[h.actor].cards.map(c=>c[0]+({s:'♠',h:'♥',d:'♦',c:'♣'})[c[1]]).join(' ');
    box.innerHTML=`<header><div><h2 id="rr-range-title">我的翻前范围</h2>
        <small>自我对弈 · 训练 ${fmt(trained.trainSamples)} 次 · 决策前底池 ${fmt(h.pot)} 筹码</small></div>
        <button class="circle" aria-label="关闭我的范围" data-rr-close>×</button></header>
      <div class="rr-range-filter" role="group" aria-label="按行动查看频率">
        <button data-rr-filter="-1">全部行动</button>
        ${display((a,i)=>`<button data-rr-filter="${i}">${swatch(i)}${groupName(i)}</button>`)}
      </div>
      <div class="rr-value-bar">
        <button data-rr-eval aria-pressed="false">计算全范围 EV</button>
        <small role="status"></small>
      </div>
      <div class="rr-range-layout">
        <div class="rr-range-grid" role="group" aria-label="起手牌策略，方向键可切换牌型"></div>
        <section>
          <div class="rr-range-detail" aria-live="polite"></div>
          <button data-rr-home>回到本手 · ${esc(pocket)}</button>
          <small data-rr-legend></small>
        </section>
      </div>`;
    const grid=box.querySelector('.rr-range-grid'),detail=box.querySelector('.rr-range-detail');
    const origin=classes.indexOf(key);
    let selected=origin,range=null,busy=null,shown=-1;
    const toggle=box.querySelector('[data-rr-eval]'),status=box.querySelector('[role=status]');
    const hint=()=>{
      toggle.setAttribute('aria-pressed',!!range);
      toggle.textContent=range?'返回本手 EV':trained.range?'查看全范围 EV':'计算全范围 EV';
      status.textContent=range?'每类 '+fmt(range.n)+' 组 · 全范围混合 EV '+chips(range.mix)+' 筹码':
        '保留牌谱与下注额，重新为 169 类手牌估值。';
    };
    hint();
    toggle.onclick=async()=>{
      if(busy)return;
      const controller=new AbortController();
      busy=controller;
      const timer=setTimeout(()=>controller.abort(),120000);
      toggle.disabled=true;
      status.textContent='正在给 169 类手牌分别发牌并比较行动…';
      try{
        range=range?null:await evaluateRange(context,trained,controller);
        if(!box.open)return;
        hint();
        filter(shown);
        select(selected);
      }catch(error){
        if(box.open)status.textContent=error.name==='AbortError'?'计算超时，仍可查看原结果。':error.message;
      }finally{
        clearTimeout(timer);
        toggle.disabled=false;
        busy=null;
      }
    };
    const cells=classes.map((k,index)=>{
      const button=document.createElement('button');
      button.textContent=k;button.dataset.rrClass=k;
      button.tabIndex=-1;
      button.setAttribute('aria-pressed','false');
      button.classList.toggle('rr-origin',index===origin);
      button.onclick=()=>select(index);
      grid.append(button);
      return button;
    });
    function select(index){
      const actual=index===origin,row=table.get(classes[index]);
      for(const i of [selected,index]){
        cells[i].tabIndex=i===index?0:-1;
        cells[i].setAttribute('aria-pressed',i===index);
      }
      selected=index;
      box.querySelector('[data-rr-home]').hidden=actual;
      detail.innerHTML=`<h3>${classes[index]} ${actual?'<span>本手 · '+esc(pocket)+'</span>':''}</h3>`;
      if(!row.visits){
        detail.insertAdjacentHTML('beforeend','<p>训练未抽到这类手牌，没有可用频率。</p>');
        return;
      }

      const estimate=range?.rows.get(classes[index]);
      if(estimate){
        const e=estimate,[top,runner]=menu.slice().sort((i,j)=>e.ev[j]-e.ev[i]);
        const diff=e.ev[top]-e.ev[runner],se=e.difference_se[top][runner];
        detail.innerHTML=`<h3>${classes[index]} <span>牌型平均 · 筹码</span></h3>
          <small>到达率 ${percent(e.reach)} · 混合 EV ${chips(e.mix_ev)}</small>
          <div class="rr-range-actions" data-actual="true" data-rr-estimate>
            <div><span>行动</span><span>频率</span><span>EV</span></div>
            ${display((a,i)=>`<div data-rr-index="${i}" data-action="${a.action}" data-total="${a.to}">
              <span>${swatch(i)}${groupLabel(trained,i,name)}</span><b>${percent(e.frequencies[i])}</b>
              <strong>${chips(e.ev[i])}</strong>
            </div>`)}
          </div>
          <small>估值最高的两项为 ${groupName(top)} 和 ${groupName(runner)}。相差 ${chips(diff)}，配对标准误 ${chips(se)}。${diff<=3*se?'两项暂时难分高低。':''}</small>
          <small>本表重新抽取花色与对手底牌。返回本手可查看原牌谱中具体花色的 EV。</small>`;
        return;
      }
      detail.insertAdjacentHTML('beforeend',`<small>这类手牌训练 ${fmt(row.visits)} 次</small>
        <div class="rr-range-actions" data-actual="${actual}">
          <div><span>行动</span><span>频率</span>${actual?'<span>EV · 筹码</span>':''}</div>
          ${display((a,i)=>`<div data-rr-index="${i}" data-action="${a.action}" data-total="${a.to}">
            <span>${swatch(i)}${groupLabel(trained,i,name,actual?mine:null,actual?prior:null)}</span>
            <b>${percent(row.frequencies[i])}</b>${actual?'<strong>'+chips(a.ev)+'</strong>':''}
          </div>`)}
        </div><small>${actual?'EV 只对应本手的具体花色，从当前决策起算。':'点击「全范围 EV」可查看这类手牌的收益。'}</small>`);
    }
    const filters=box.querySelectorAll('[data-rr-filter]');
    const short=new Intl.NumberFormat('en-US',{notation:'compact',maximumSignificantDigits:3});
    function filter(which){
      shown=which;
      filters[0].textContent=range?'混合 EV':'全部行动';
      box.querySelector('[data-rr-legend]').textContent=range?
        '绿色为正收益，红色为负收益，灰色接近零。点上方行动切换各牌型的 EV，单位为筹码。':
        '右上三角为同花，左下为非同花。色条宽度表示该牌型的行动频率。斜纹表示训练未抽到。';
      for(const btn of filters)btn.setAttribute('aria-pressed',+btn.dataset.rrFilter===which);
      cells.forEach((button,j)=>{
        const k=classes[j],row=table.get(k),parts=[],labels=[];
        if(range){
          const r=range.rows.get(k);
          const ev=which<0?r.mix_ev:r.ev[which],se=which<0?r.mix_se:r.se[which];
          const size=Math.abs(ev)/context.query.bb;
          // Same BB scale for every selection. Thin estimates remain in
          // the detail panel even when rounded to zero in the cells.
          const strength=Math.sqrt(size/(size+6));
          const tint=ev<0?[156,55,73]:[19,126,89];
          button.style.background='rgb('+[37,53,63].map((v,i)=>Math.round(v+(tint[i]-v)*strength)).join(',')+')';
          button.dataset.ev=ev;
          button.dataset.label=Math.abs(ev)<.005?'0':short.format(ev);
          button.title=k+' · '+(which<0?'混合':groupName(which))+' EV '+chips(ev)+' 筹码 · 标准误 '+chips(se);
          button.setAttribute('aria-label',button.title);
          return;
        }
        delete button.dataset.ev;
        delete button.dataset.label;
        let left=0;
        if(row.visits)menu.forEach(i=>{
          const width=100*row.frequencies[i];
          if(which>=0&&which!==i)return;
          if(width||i===which)labels.push(groupName(i)+' '+percent(row.frequencies[i]).replace('&lt;','<').replace('&gt;','>'));
          if(width)parts.push(colors[i]+' '+left+'% '+(left+width)+'%');
          left+=width;
        });
        parts.push('#1b3036 '+left+'% 100%');
        button.style.background=row.visits?'linear-gradient(to right,'+parts.join(',')+')':'';
        button.classList.toggle('rr-untrained',!row.visits);
        button.title=k+(k===key?' · 本手':'')+' · '+(row.visits?labels.join(' / '):'未训练');
        button.setAttribute('aria-label',button.title);
      });
    }
    for(const b of filters)b.onclick=()=>filter(+b.dataset.rrFilter);
    grid.onkeydown=e=>{
      const step={ArrowUp:-13,ArrowDown:13,ArrowLeft:-1,ArrowRight:1}[e.key];
      if(!step)return;
      e.preventDefault();
      if(cells[selected+step]){select(selected+step);cells[selected].focus();}
    };
    box.querySelector('[data-rr-home]').onclick=()=>{select(origin);cells[origin].focus();};
    box.querySelector('[data-rr-close]').onclick=()=>box.close();
    box.onclose=()=>{busy?.abort();box.remove();};
    filter(-1);select(origin);
    document.body.append(box);
    box.showModal();
  }
  function clear(){
    const prior=active;
    active=null;
    prior?.callAudit?.abort();
    window.reviewInsight?.close();
    window.reviewSizes?.close();
    el('rr-range')?.close();
    prior?.controller?.abort();
    prior?.events.abort();
    return !!prior?.answered;
  }
  const closesOnCall=h=>window.callEquity?.closesOnCall(h)??false;
  function reviewFrame(h,data){
    const seat=h.seats[h.actor],l=h.legal;
    const preflop=h.street==='preflop';
    const cap=seat.bet+seat.stack,live=h.seats.some(s=>s.bet>0),call=l.call_add;
    const raising=canSizeRaise(l);
    const jam=l.all_in&&call<seat.stack;
    const cover=Math.min(cap,Math.max(seat.bet+call,...h.seats.filter((s,i)=>i!==h.actor&&s.state==='active').map(s=>s.bet+s.stack)));
    if(!validChip(cap)||!validChip(call)||typeof l.all_in!=='boolean'||
        (raising&&(!validChip(l.min_raise_to)||l.max_raise_to!==cap||l.min_raise_to>cap)))return false;
    const raised=live?'加注到':'下注';
    const original=data.original;
    // Canonicalize a shove, including when the only possible increase is
    // shorter than the minimum full raise. An all-in call remains a call.
    function normalize(a){
      if(a.action==='raise_to'&&a.to===cap)return {action:'all_in',to:0};
      return {action:a.action,to:a.to};
    }
    function name(a){
      const labels={check:'过牌',fold:'弃牌',call:(call===seat.stack?'全压跟注 ':'跟注 ')+fmt(call),
        all_in:'全压至 '+fmt(cap),raise_to:raised+' '+fmt(a.to)};
      return labels[a.action];
    }
    function legal(a){
      if(!a||!validChip(a.to))return false;
      if(a.action==='raise_to')return raising&&a.to>=l.min_raise_to&&a.to<cap;
      return !a.to&&(call>0&&(a.action==='fold'||a.action==='call')||
        call===0&&a.action==='check'||jam&&a.action==='all_in');
    }
    if(!original||!legal(normalize(original)))return false;
    return {h,data,seat,l,preflop,cap,live,call,raising,jam,cover,raised,original,normalize,name,legal};
  }
  // Both the blind retry and the whole-hand report value an exact action
  // against the same menu. Scope cancellation to the caller, never the frame.
  const initialSamples=2000;
  const reviewTimeout=preflop=>preflop?40000:8500;
  function prepareReview(frame,pick,owner,isCurrent){
    const {h,data,seat,l,preflop,cap,call,jam,original,normalize,name,legal}=frame;
    const include_to=[...new Set([pick,normalize(original)].filter(a=>a.action==='raise_to').map(a=>a.to))].sort((a,b)=>a-b);
    const params={...data.request,include_to,explain:true,...(preflop?{}:{response_check:true})};
    const responseReview=result=>window.reviewResponse.build(result,{validEstimates,direction,name});
    // New seeds are unrelated to the real deal. Retrying a failed request
    // or asking for more trials keeps the paired prefix reproducible.
    if(!seeds.has(h)||seeds.get(h).owner!==owner)
      seeds.set(h,{owner,seed:crypto.getRandomValues(new Uint32Array(1))[0]});
    const {seed}=seeds.get(h);
    async function read(query,controller){
      if(!isCurrent())throw Error('当前复盘已结束。');
      if(query.viewer!==h.actor||!same(query.hole,seat.cards))
        throw Error('你的座位或手牌与牌谱不一致。');
      const resp=await fetch('/api/study/review',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify(query),signal:controller.signal});
      const result=await resp.json().catch(()=>null);
      if(!isCurrent())throw Error('当前复盘已结束。');
      controller.signal.throwIfAborted();
      if(resp.status===429||resp.status===503)throw Error('当前服务繁忙，请稍后重试。');
      if(!resp.ok||!result)throw Error(result?.error||'服务未能读取该局面，请核对牌谱。');
      const p=result.position;
      if(!p||h.street!==p.street||h.pot!==p.pot||h.actor!==p.actor||!same(h.board,p.board)||
         !p.legal||['call_add','all_in','check','min_raise_to','max_raise_to'].some(k=>l[k]!==p.legal[k])||
         p.seats?.length!==h.seats.length||h.seats.some((s,i)=>['bet','stack','paid','state'].some(k=>s[k]!==p.seats[i]?.[k])))
        throw Error('重放与牌谱中的筹码或行动条件不一致，无法比较。');
      if(!result.review_ready){
        const message=result.review_status==='range_unavailable'?'未能在时限内还原范围。':
          '有效样本不足'+(validChip(result.samples)?'（'+sampleCount(result.samples,query.max_samples)+'）':'')+'。';
        throw Object.assign(Error(message),{needTime:true});
      }
      if(result.method!=='paired_rollout'||result.range_model!=='conditioned_v2'||result.seed!==query.seed||
        !validChip(result.samples)||result.samples<8||result.samples>query.max_samples||!validEstimates(result.actions)||
        result.actions.some((a,i,all)=>!legal(a)||all.findIndex(v=>matches(v,a))!==i))
        throw Error('模拟结果不完整，未计算成绩。');
      return result;
    }
    async function evaluate(count,controller,extended=false,previous=null){
      const query={...params,seed,...(preflop?{adaptive:true}:{}),budget_ms:extended||count===10000?2000:1250,max_samples:count};
      const result=await read(preflop&&jam?{...query,stress:true}:query,controller);
      controller.signal.throwIfAborted();
      const trained=preflop&&strategy(result,params.hole,seed,count);
      if(previous?.trained&&!trained)throw Error('自我对弈未完成。');
      const {actions,samples}=trained||result;
      const find=a=>actions.findIndex(v=>matches(v,a));
      const mine=find(pick),prior=find(normalize(original));
      if(mine<0||prior<0)throw Error('未找到所选金额或原行动，不能用邻近金额比较。');
      if(previous?.trained)align(previous.trained,trained,true);
      const basic=rank(result,trained?.reps);
      const ranking=trained?rank(trained):basic;
      const {first,decisive}=ranking;
      const selected=trained?trained.reps[mine]:mine;
      const equivalent=trained&&mine!==prior&&selected===trained.reps[prior];
      const changedTop=trained&&first!==trained.reps[basic.first];
      const check=result.jam_check,shove=actions.findIndex(a=>a.action==='all_in');
      const passive=actions.findIndex(a=>a.action===(call?'fold':'check'));
      const baseline=call?check?.fold_ev:check?.check_ev;
      const eligible=preflop&&jam;
      const evidence=eligible&&!result.jam_check_error&&check?.method==='prefix_jam_self_play'&&
        shove>=0&&passive>=0&&check.seed===seed&&check.to===cap&&check.samples===count&&
        [baseline,check.ev,check.se].every(Number.isFinite)&&check.se>=0&&
        rate(check.all_fold_frequency)&&rate(check.base_all_fold_frequency)&&jamEvidence(check,baseline,call>0);
      const ready=!!evidence;
      const jamSide=evidence?.side??0;
      const jamModels=ready&&trained?[result,trained]:[];
      const jamSplit=jamModels.find(m=>direction(m,shove,passive)*jamSide<0);
      const jamSwap=jamModels.some(m=>(m.actions[shove].ev-m.actions[passive].ev)*(check.ev-baseline)<0);
      const risk=eligible&&(!ready||first===shove||selected===shove||jamSwap);
      const stable=trained&&!changedTop&&!risk&&decisive&&basic.decisive;
      return {query,result,trained,actions,samples,find,mine,prior,basic,ranking,selected,equivalent,
        changedTop,check,baseline,eligible,evidence,ready,jamSide,jamSplit,jamSwap,risk,stable};
    }
    return {params,seed,responseReview,read,evaluate};
  }
  // An EV is still useful when the independent checks disagree. Do not
  // attach a decisive label to a different pair than the one displayed.
  function multiwayRates(result){
    if(result.position.seats.filter(s=>s.state==='active').length<3)return;
    const rates=result.actions.map((a,i)=>{
      const groups=result.explanation?.responses?.[i]?.responder_counts;
      if(!Array.isArray(groups)||groups.length!==result.position.seats.length||
        groups.some(g=>!validChip(g?.count)||(g.count?!Number.isFinite(g.mean_ev):g.mean_ev!==null))||
        groups.reduce((n,r)=>n+r.count,0)!==result.samples||
        !equal(groups.reduce((v,r)=>v+r.count*r.mean_ev,0)/result.samples,a.ev))return null;
      return groups.slice(2).reduce((n,r)=>n+r.count,0)/result.samples;
    });
    if(rates.every(rate=>rate!==null))return rates;
  }
  function originalResult(frame,values,responseReview){
    const {preflop,name,data}=frame;
    const {result,trained,actions,prior:index,samples,ranking,stable,changedTop,
      eligible,ready,risk,jamSwap}=values;
    const rows=actions.map((a,i)=>({action:a.action,to:a.to,label:name(a),ev:a.ev,se:a.se,
      // A rollout has no policy. Only the validated preflop model assigns
      // frequencies, with all covering wagers sharing a single probability.
      ...(trained?{frequency:a.frequency,representative:trained.reps[i]}:{})}));
    const model=trained?'翻前自我对弈':preflop?'翻前基础模拟':'翻后基准模拟';
    const top=ranking.first,gap=ranking.gap(index);
    const best=gap===0?index:top;
    const se=actions[best].difference_se[index];
    const joint=actions.some((a,i)=>i!==best&&a.ev===actions[best].ev);
    function caution(){
      if(result.samples<initialSamples)return '模拟未达到目标样本数，暂不判分。';
      if(preflop&&!trained)return '未取得匹配的自我对弈结果，仅展示基础模拟。';
      if(joint)return trained&&trained.aliases[top].length?'最高项有等效下注金额，无法指定唯一打法。':
        '多种打法的模拟 EV 并列最高。';
      if(preflop){
        if(eligible&&!ready)return '未能完成全压复核。';
        if(changedTop)return '自我对弈和基础模拟中，EV 最高的行动不同。';
        if(jamSwap)return '全压复核与其他模型的排序不同。';
        if(risk)return '全压收益取决于对手如何跟注。';
        if(!stable)return '考虑抽样误差后，最高项优势不明确。';
      }else{
        let responses;
        try{responses=responseReview(result);}
        catch{return '跟注规则对照不完整，仅展示基准模拟。';}
        if(best!==index&&responses.split(best,index))
          return '不同跟注规则下，基准最高项和原行动的优劣反转。';
        if(result.response_check.profiles.some(p=>p.actions.some(a=>a.ev>p.actions[best].ev)))
          return '改变对手跟注规则后，最高项发生变化。';
        const {status}=responses.verdict(index);
        if(best===index?status!=='ahead':!responses.wins(best,index))
          return '三种跟注规则下未能确认明显优势。';
      }
      return '';
    }
    const warning=caution();
    // Response groups describe baseline simulations, never a fitted policy.
    return {rows,best,index,gap,se,confirmed:!warning&&!data.assumedRake,model,warning,samples,
      multiway:trained?undefined:multiwayRates(result)};
  }
  async function evaluateOriginal(h,data,{signal}={}){
    const owner=window.riverAccount?.username;
    const allowed=()=>window.riverAccount?.canStudy!==false&&window.riverAccount?.username===owner;
    if(signal?.aborted)throw new DOMException('已取消复盘。','AbortError');
    if(!allowed())throw Error('复盘需要研究权限。');
    const frame=h?.legal&&h.seats?.[h.actor]&&data?.request&&reviewFrame(h,data);
    if(!frame||!same(data.request.board,h.board))throw Error('无法核验原行动或当前牌面。');
    const pick=frame.normalize(frame.original);
    const {evaluate,responseReview}=prepareReview(frame,pick,owner,allowed);
    const controller=new AbortController();
    const cancel=()=>controller.abort();
    signal?.addEventListener('abort',cancel,{once:true});
    window.addEventListener('pokerlab-account-reset',cancel);
    const timer=setTimeout(()=>controller.abort(new DOMException('估值请求超时。','TimeoutError')),
      reviewTimeout(frame.preflop));
    try{
      const values=await evaluate(initialSamples,controller);
      controller.signal.throwIfAborted();
      if(!allowed())throw Error('当前账号已切换，请重新打开牌谱。');
      return originalResult(frame,values,responseReview);
    }finally{
      clearTimeout(timer);
      signal?.removeEventListener('abort',cancel);
      window.removeEventListener('pokerlab-account-reset',cancel);
    }
  }
  // Both the simulated and solved exercises replay only the chosen action.
  // The original opponents' later responses no longer belong to this line.
  function showChoice(h,pick,show){
    const seat=h.seats[h.actor],cap=seat.stack+seat.bet;
    const total=pick.action==='all_in'?cap:pick.action==='raise_to'?pick.to:
      pick.action==='call'?seat.bet+h.legal.call_add:seat.bet;
    const amount=total-seat.bet;
    const kind=['raise_to','all_in'].includes(pick.action)?(h.seats.some(s=>s.bet>0)?'raise':'bet'):pick.action;
    const player={...seat,bet:total,paid:seat.paid+amount,stack:seat.stack-amount,
      state:kind==='fold'?'folded':amount===seat.stack?'all_in':'active'};
    show({seat:h.actor,street:h.street,kind,amount,to:total,all_in:player.stack===0},player);
  }
  function mount(h,data,show,stop){
    const frame=reviewFrame(h,data);
    if(!frame)return false;
    const panel=el('review');
    const {seat,l,preflop,cap,live,call,raising,jam,cover,raised,original,normalize,name,legal}=frame;
    const state={answered:false,controller:null,owner:window.riverAccount?.username,events:new AbortController()};
    active=state;
    panel.addEventListener('click',e=>{
      if(!current(state)){e.preventDefault();e.stopImmediatePropagation();}
    },{capture:true,signal:state.events.signal});
    const quick=[];
    if(raising){
      for(const [to,label] of wagerTargets(h,h.bb||data.bb,l.min_raise_to,cap))quick.push({label,to});
    }
    const option=(action,label)=>'<button data-replay="choose" data-move="'+action+'">'+label+'</button>';
    const left=h.seats.filter(s=>s.state!=='folded').length;
    panel.innerHTML=`<section class="rr-question">
      <div class="rr-title"><strong>你会怎么打？</strong><small>${left} 人在池 · ${preflop?'翻前自我对弈':'模拟 EV'}</small></div>
      ${raising?`<div class="rr-size">
        <label for="rr-amount">${live?'加注到':'下注额'}</label>
        <input id="rr-amount" aria-label="下注总额" type="number" inputmode="numeric" step="1" required min="${l.min_raise_to}" max="${cap}" value="${l.min_raise_to}">
        <input id="rr-slider" aria-label="调整下注总额" type="range" min="${l.min_raise_to}" max="${cap}" value="${l.min_raise_to}">
        <div class="rr-presets">${quick.map(v=>'<button data-size="'+v.to+'">'+v.label+'</button>').join('')}</div>
      </div>`:''}
      <div class="rr-options">
        ${call?option('fold','弃牌')+option('call',name({action:'call'})):option('check','过牌')}
        ${raising?option('raise_to',raised+' <b id="rr-to">'+fmt(l.min_raise_to)+'</b>'):''}
        ${jam?option('all_in','全压 <b>'+fmt(cap)+'</b>'):''}
      </div>
      <small class="rr-disclosure">作答后比较各项收益。只依据你的底牌、当前牌面和此前公开行动模拟。${data.assumedRake?'旧牌谱未记录抽水规则，按零抽水估算。':data.request.rake_bps?'按原桌抽水结算。':''}</small>
    </section>`;
    const amount=el('rr-amount'),slider=el('rr-slider');
    function update(n){
      if(n!=null)amount.value=n;
      const to=amount.valueAsNumber;
      const valid=amount.checkValidity()&&Number.isSafeInteger(to);
      if(valid)slider.value=to;
      el('rr-to').textContent=valid?fmt(to):'—';
      panel.querySelector('[data-move="raise_to"]').disabled=!valid;
      for(const btn of panel.querySelectorAll('[data-size]'))btn.setAttribute('aria-pressed',Number(btn.dataset.size)===to);
    }
    if(raising){
      amount.oninput=()=>update();
      slider.oninput=()=>update(slider.value);
      update();
    }

    function act(pick){
      if(state.answered||!legal(pick))return;
      stop();
      state.answered=true;
      showChoice(h,pick,show);
      const {params,seed,responseReview,read,evaluate}=prepareReview(frame,pick,state.owner,()=>current(state));
      let displayed=null;
      const retry='<button data-replay="retry">重试本题</button>';
      async function compare(count,trigger=null,extended=false){
        if(!current(state)||state.controller||trigger&&!trigger.isConnected)return;
        const controller=new AbortController();
        state.controller=controller;
        const timer=setTimeout(()=>controller.abort(),reviewTimeout(preflop));
        const previous=displayed;
        const buttons=panel.querySelectorAll('[data-more],[data-complete],[data-stability],[data-rr-robust],[data-rr-branches]');
        if(trigger){
          buttons.forEach(b=>b.disabled=true);
          panel.querySelector('[data-review-error]').hidden=true;
          trigger.textContent='正在估值 · 目标 '+fmt(count)+' 组…';
        }else panel.innerHTML='<div class="rr-title"><strong>已选 '+name(pick)+'</strong><span role="status">'+
          (preflop?'正在训练翻前策略并复算 EV…':'正在比较各项 EV…')+'</span>'+retry+'</div>';
        try{
          const {query,result,trained,actions,samples,find,mine,prior,basic,ranking,selected,equivalent,
            changedTop,check,baseline,eligible,evidence,ready,jamSide,jamSplit,jamSwap,risk,stable}=
            await evaluate(count,controller,extended,previous);
          if(!current(state))return;
          controller.signal.throwIfAborted();
          const p=result.position;
          const closingPrice=window.callEquity?.closingPrice(h);
          const responses=query.response_check?responseReview(result):null;
          const {order,first,best,gap,notice}=ranking;
          const merged=trained&&order.length!==actions.length;
          const chosen=actions[mine];
          const loss=best.ev-chosen.ev,change=chosen.ev-actions[prior].ev;
          if(previous){
            if(previous.ready&&!ready)throw Error('全压复核未完成。');
            if(result.samples<previous.basic)throw Error('本次基础模拟只完成 '+sampleCount(result.samples,count)+'。');
            if(result.samples===previous.basic&&samples<=previous.samples&&
               !(trained&&!previous.trained)&&!(ready&&!previous.ready))
              throw Error('本次没有取得更多样本。');
          }
          // Only a retry at the same sample size can reuse checked fits.
          // A budget increase gets its own plan even when its seed is unchanged.
          const keep=trained&&previous?.trained&&previous.count===count;
          if(keep&&!same(previous.trained.actions,trained.actions))throw Error('本次训练结果与上次不一致。');
          const progress=keep?previous.progress:{};
          // Both estimates must separate the SAME pair in opposite
          // directions. Equal EVs and noisy changes of leader stay neutral.
          const opposed=(i,j)=>direction(result,i,j)*direction(trained,i,j)<0;
          const leaderSplit=changedTop&&opposed(first,basic.first);
          const baseChange=result.actions[mine].ev-result.actions[prior].ev;
          const swap=trained&&!equivalent&&baseChange*change<0;
          const pickSplit=swap&&opposed(mine,prior);
          const split=leaderSplit||pickSplit||!!jamSplit;
          const confident=stable&&!swap;
          const decision=responses?.verdict(mine);
          const title=!preflop?decision.heading:
            !trained?'自我对弈未完成':split?'两种估算的结论相反':eligible&&!ready?'全压复核未完成':
            changedTop||swap||jamSwap?'暂时难分高低':risk?'全压取决于回应':!confident?'暂时难分高低':
            first===selected?'你的选择领先':'你的选择落后';
          const feedback=!trained?(result.adaptive_error?'未取得可用的训练结果。':'训练结果与本题不匹配。')+'仅展示基础模拟，暂不判分。':
            leaderSplit?'基础模拟中'+name(basic.best)+'明显优于'+name(best)+'，自我对弈中恰好相反。暂不判分。':
            pickSplit?'与原行动相比，你选的打法在基础模拟中明显'+(baseChange>0?'更好':'更差')+'，自我对弈中恰好相反。暂不判分。':
            jamSplit?(jamSplit===trained?'自我对弈':'基础模拟')+'中全压明显'+(jamSide<0?'好于':'差于')+(call?'弃牌':'过牌')+'，全压复核中恰好相反。暂不判分。':
            changedTop?'基础模拟中'+name(basic.best)+'的 EV 最高，与自我对弈的'+name(best)+'不同。但至少一边的差距不够明显，暂不判分。':
            swap?'你的选择和原行动在两次估值中顺序互换，但差距不够明确，暂不判分。':
            eligible&&!ready?'未能复核全压，暂不判分。':
            jamSwap?'全压和'+(call?'弃牌':'过牌')+'的排序有变化，'+(evidence.se==null?'缺少这两项的配对误差':'但差距不够明确')+'，暂不判分。':
            risk?'全压收益取决于对手如何跟注，暂不判分。':
            !confident?'抽样波动可能影响排序，暂不判分。':'两种估值都支持同一最高项，仅限本次候选行动。';
          const alternative=ready?
            `<details class="rr-jam"><summary>全压复核 · 只允许对手跟注或弃牌</summary>
              <p data-jam-check>全压 EV 为 <b>${chips(check.ev)}</b>，${call?'弃牌':'过牌到底'} EV 为 ${chips(baseline)}。${evidence.se==null?'缺少配对误差，无法判断差距。':
                '差值的配对标准误为 <span data-jam-se>'+chips(evidence.se)+'</span>。'+(jamSide?'':'差距尚不明确。')}</p>
              <p>仍能行动的对手全部弃牌的比例，在基础模拟中为 ${percent(check.base_all_fold_frequency)}，在全压复核中为 ${percent(check.all_fold_frequency)}。之后每条街都过牌，直到摊牌。</p></details>`:
            eligible?'<small class="rr-summary">全压复核未完成。</small>':'';
          const pairedGap=chosen.difference_se[prior],pairBounds=chosen.difference_loo[prior];
          const tooClose=!equivalent&&(samples<128||Math.abs(change)<=3*pairedGap||pairBounds[0]*pairBounds[1]<=0);
          const text=mine===prior?'与原行动相同。':equivalent?'与原行动 '+name(actions[prior])+' 等效。':
            '相对原行动 '+name(actions[prior])+'，估值'+(change===0?'相同':(change>0?'高 ':'低 ')+chips(Math.abs(change))+' 筹码')+
            (change!==0&&tooClose?'，差距尚不明确。':'。');
          const lossText='<b id="rr-loss">'+(loss>0&&loss<.001?'&lt;0.001':chips(loss))+'</b> 筹码';
          const relative=loss>0?'<span class="rr-exchange">'+
            '<b data-loss-bb>'+(loss/params.bb<.001?'&lt;0.001':chips(loss/params.bb))+'</b> BB'+
            (h.pot>0?' · 占决策前底池 <b data-loss-pot>'+percent(loss/h.pot)+'</b>':'')+'</span>':'';
          const summary='<p class="rr-pick">你选了 <b>'+name(pick)+'</b>，'+(responses?'基准 ':'')+'EV <b data-pick-ev>'+chips(chosen.ev)+'</b> 筹码。'+
            (equivalent?text:'')+'<span class="rr-difference"'+(responses&&loss===0?' hidden':'')+'>'+
            (first===selected||!loss?'与最高 EV 相差 '+lossText:'比最高项 <b>'+name(best)+'</b> 低 '+lossText)+
            (relative?'，约合 '+relative:'')+'。</span></p>';
          const row=i=>{
            const a=actions[i];
            return `<div class="rr-row${i===first&&(responses?decision.status==='ahead'||decision.status==='behind'&&decision.j===first:confident)?' leading':''}${i===selected?' selected':''}" data-eval="${a.action}" data-total="${a.to}">
              <div>${trained?groupLabel(trained,i,name,mine,prior,i===first):name(a)+'<small>'+[i===first?(responses?'基准最高':'最高'):'',i===mine?'你选的':'',i===prior?'原行动':''].filter(Boolean).join(' · ')+'</small>'}</div>
              ${trained?'<span class="rr-frequency" data-frequency>'+percent(a.frequency)+'<i style="width:'+100*a.frequency+'%"></i></span>':''}
              <strong>${chips(a.ev)}</strong><span>${chips(gap(i))}</span>
              <span>${i===first?'—':chips(a.difference_se[first])}</span></div>`;
          };
          const scale=chosen.difference_se[first],bounds=best.difference_loo[mine];
          const calling=actions.findIndex(a=>a.action==='call');
          const reason=responses&&best.action==='fold'&&calling>=0&&responses.wins(first,calling)?
            '已投入的 '+fmt(seat.paid)+' 不会因跟注而退回。再付 '+fmt(call)+' 跟注，在基准模拟里平均还要亏 '+chips(-actions[calling].ev)+'。':'';
          const tools=`<button data-insight hidden>查看范围与回应 →</button>
            ${raising&&cover>l.min_raise_to?'<button data-other-sizes>比较其他金额</button>':''}`;
          const comparison=trained?`<details class="rr-base">
            <summary>基础模拟 <span data-base-count>${sampleCount(result.samples,count)}</span> · 查看范围与回应${raising&&cover>l.min_raise_to?'、比较金额':''}</summary>
            <p>下面的 EV、对手回应和金额试算采用基础模拟。要用新金额训练，请重试本题。</p>
            <div class="rr-base-row"><span>行动</span><span>基础 EV</span><span>距最高</span></div>
            ${basic.order.map(i=>{
              const a=result.actions[i];
              return '<div class="rr-base-row" data-base="'+a.action+'" data-total="'+a.to+'"><span>'+name(a)+
                (i===mine?' · 你选的':'')+'</span><b>'+chips(a.ev)+'</b><span>'+chips(basic.gap(i))+'</span></div>';
            }).join('')}
            <div class="rr-after">${tools}</div></details>`:'';
          const partial=result.samples<count;
          const incomplete=partial||preflop&&!trained||eligible&&!ready;
          // Build off-screen. A rejected response or detail panel must not
          // replace the still usable result, its amount, or its review plan.
          const draft=document.createElement('div');
          draft.innerHTML=`<section class="rr-answer" ${decision?'data-rc-status="'+decision.status+'"':''} data-model="${trained?'adaptive':preflop?'fallback':'rollout'}">
            <div class="rr-title"><strong>${title}</strong><small data-main-count>${trained?'自我对弈':preflop?'基础模拟':'基准模拟 EV'} · ${sampleCount(samples,count)}</small>${retry}</div>
            <div class="rr-context">
              <span class="rr-pocket">我 ${holding(params.hole)}</span>
              <span class="rr-public">${holding(h.board)||'翻前'}</span>
              <span>决策前底池 <b>${fmt(h.pot)}</b>${call?' · 需跟 <b>'+fmt(call)+'</b>':''}</span>
              ${closingPrice?'<span data-closing-price>'+esc(closingPrice)+'</span>':''}
            </div>
            ${decision?'<p class="rc-note" role="status">'+decision.note+'</p>':''}
            ${decision?.reason?'<small class="rc-reason">'+decision.reason+'</small>':''}
            ${summary}
            ${preflop?'<p class="rr-feedback" role="status">'+feedback+'</p>':''}
            ${incomplete?'<div class="rr-partial"><span>'+(partial?'基础模拟完成 '+sampleCount(result.samples,count):'本次分析未完成')+
              '</span><button data-complete>按原目标重算</button></div>':''}
            <div class="rr-units"><span>EV 和差额以筹码计</span>
              <button class="plain" data-rr-error-bars aria-controls="rr-values" aria-pressed="false">显示标准误</button>
            </div>
            <div id="rr-values" class="rr-values">
              <div class="rr-row rr-head"><span>行动</span>${trained?'<span>频率</span>':''}<span>EV</span><span>距最高</span><span>${trained?'差值<br>标准误':'与最高项之差<br>的标准误'}</span></div>
              ${order.map(row).join('')}
            </div>
            ${mine!==prior&&!equivalent?'<small class="rr-summary rr-vs-prior">'+(responses?'基准模拟中，':'')+text+'</small>':''}
            ${responses?'<div data-rc-panel></div>':''}
            ${merged?`<small class="rr-summary" data-rr-merged>对手最多能跟到 ${fmt(cover)} 筹码，超出部分会退回。覆盖所有对手的金额等效，训练频率合并显示。</small>`:''}
            ${trained?`<small class="rr-summary">${trained.key} · 训练中出现 ${fmt(trained.visits)} 次。频率来自训练，EV 用独立发牌从当前决策起算。</small>`:
              reason?'<small class="rr-summary">'+reason+'</small>':''}
            ${window.callEquity&&closesOnCall(p)?`<details class="ce-case">
              <summary>跟注值得吗？<small>再付 ${fmt(call)} · 比较对手范围</small></summary>
              <div data-rr-call></div></details>`:''}
            ${comparison}
            ${alternative}
            <div class="rr-after">
              ${trained?'<button data-rr-range aria-haspopup="dialog">查看我的范围</button><button class="plain" data-stability aria-expanded="false" aria-controls="rr-stability">稳定性复核</button>':tools}
              ${trained?'<button class="plain" data-rr-robust aria-controls="rr-robust" aria-expanded="false">换策略再算</button>':''}
              ${count<10000?'<button class="plain" data-more>增加模拟预算</button>':''}
            </div>
            <p data-review-error role="status" hidden></p>
            ${trained?`<section id="rr-robust" hidden>
              <div class="rr-model" hidden><button data-rr-branches aria-pressed="false" aria-controls="rr-branches">换应对模型</button><small></small></div>
              <p role="status"></p><div class="rr-refit-body"></div><div id="rr-branches" hidden></div>
            </section>`:''}
            ${trained?'<section id="rr-stability" hidden><p role="status"></p><div class="rr-stats"></div></section>':''}
            ${!merged&&raising&&cap>cover&&cover<=l.min_raise_to?'<small class="rr-summary">本街对手最多能跟到 '+fmt(cover)+' 筹码。所有合法加注都达到或超过此金额，多余筹码会退回。</small>':''}
            <details><summary>如何估算 · 本手范围与抽样误差</summary>
              ${trained?'<p>自我对弈把这些行动和金额放在一起训练。后续能跟注、弃牌、全压或按限定金额再加注，翻后按固定策略打到结算。你的选择有 '+percent(chosen.all_fold_frequency)+' 的评估样本在翻前直接赢下底池。增加预算只增加评估发牌，不增加训练次数。</p>':''}
              ${mine!==prior?'<p>相对原行动的 EV 差值为 '+chips(change)+'，配对标准误为 <b id="rr-prior-se">'+chips(pairedGap)+'</b>。'+(tooClose?'与原行动的差距尚不明确。':'')+'表格中的差额和标准误以模拟最高项为基准。</p>':''}
              <p>决策前底池 ${fmt(h.pot)}，${left} 人仍在池。${result.range_basis==='uniform'?'尚无自愿行动，底牌按剩余牌均匀抽样。':'用本手公开行动估计对手范围。'}每组共享假设底牌和未来发牌，按模型打到结算，计入边池和退款。${data.assumedRake?'旧记录按零抽水估算。':'抽水 '+(params.rake_bps/100)+'%，封顶 '+params.rake_cap+'。'}</p>
              <p>相对最高项的配对标准误为 ${chips(scale)}。删除任意一组后，差值在 ${chips(bounds[0])} 到 ${chips(bounds[1])} 筹码间。至少 128 组、差值超过 3 倍配对标准误且删除任一组仍领先时，才标明明显差距。这是提示规则，不代表置信概率。对手行为假设和候选项选择也会影响结果，无法由此证明均衡策略。</p>
            </details>
          </section>`;
          const view=draft.firstElementChild;
          if(decision){
            responses.mount(view.querySelector('[data-rc-panel]'),mine,decision.j);
            const open=panel.querySelector('.rc-check[open]');
            if(previous&&open){
              view.querySelector('.rc-check').open=true;
              const compared=previous.menu[Number(open.querySelector('select').value)];
              const renewed=compared?find(compared):-1;
              if(renewed!==-1&&renewed!==mine){
                const selector=view.querySelector('.rc-check select');
                selector.value=String(renewed);
                selector.onchange();
              }
            }
          }
          const precision=view.querySelector('[data-rr-error-bars]');
          const setPrecision=show=>{
            precision.setAttribute('aria-pressed',String(show));
            precision.textContent=show?'隐藏标准误':'显示标准误';
            view.querySelector('.rr-values').classList.toggle('with-error',show);
          };
          precision.onclick=()=>setPrecision(precision.getAttribute('aria-pressed')!=='true');
          if(previous&&panel.querySelector('[data-rr-error-bars][aria-pressed=true]'))setPrecision(true);
          if(trained)mountEvBreakdown(view.querySelector('.rr-base'),result.adaptive,params.bb,mine,name);
          const moreButton=view.querySelector('[data-more]');
          const complete=view.querySelector('[data-complete]');
          const insight=view.querySelector('[data-insight]');
          const sizes=view.querySelector('[data-other-sizes]');
          if(sizes)sizes.onclick=()=>window.reviewSizes.open({h,params,seed,position:p,responseReview,
            original:normalize(original),pick,name,legal,cap,live});
          if(result.explanation&&window.reviewInsight){
            insight.hidden=false;
            insight.onclick=()=>window.reviewInsight.open({h,result,mine,prior,name});
          }
          if(moreButton)moreButton.onclick=()=>compare(10000,moreButton);
          if(complete)complete.onclick=()=>compare(count,complete,true);
          if(trained){
            view.querySelector('[data-rr-range]').onclick=()=>openRange(h,trained,name,mine,prior,{query,read});
            wireStability({panel:view,state,initial:trained,query:{...query,explain:false},read,mine,prior,name,progress});
            wireRefits({panel:view,state,initial:trained,query,read,mine,prior,name,progress});
          }
          state.callAudit?.abort();
          panel.replaceChildren(view);
          const audit=view.querySelector('.ce-case');
          if(audit){
            const life=new AbortController();
            state.callAudit=life;
            audit.ontoggle=()=>{
              if(!audit.open||life.signal.aborted||!current(state))return;
              audit.ontoggle=null;
              window.callEquity.mount(audit.querySelector('[data-rr-call]'),{
                position:data.request,frame:p,labels:h.seats.map((s,i)=>s.name||'座位 '+(i+1)),
                reference:calling>=0?{model:trained?'翻前自我对弈':preflop?'基础模拟':'基准模拟',ev:actions[calling].ev}:undefined,
                signal:life.signal,auto:true
              });
            };
          }
          displayed={count,trained,basic:result.samples,samples,ready,progress,menu:actions};
          if(!previous&&panel.getBoundingClientRect().top>innerHeight*.6)
            panel.scrollIntoView({block:'start'});
        }catch(err){
          if(!current(state))return;
          const message=err.name==='AbortError'?'请求超时。':serviceError(err);
          if(previous){
            buttons.forEach(b=>b.disabled=false);
            trigger.textContent=count===previous.count?'已保留原估值 · 重试':'已保留原估值 · 重试加量';
            const notice=panel.querySelector('[data-review-error]');
            notice.textContent=message;
            notice.hidden=false;
            trigger.after(notice);
            return;
          }
          panel.innerHTML='<div class="rr-title"><strong>已选 '+name(pick)+'</strong><small role="alert"></small></div>'+
            '<div class="rr-after"><button id="rr-repeat">重试估值</button><button data-replay="retry">重新选择行动</button></div>';
          panel.querySelector('[role=alert]').textContent=message;
          el('rr-repeat').onclick=()=>compare(count,null,extended||err.needTime);
        }finally{
          clearTimeout(timer);
          state.controller=null;
        }
      }
      compare(initialSamples);
    }
    panel.onpointerdown=stop;
    panel.onfocusin=stop;
    panel.onclick=e=>{
      if(active!==state||state.answered)return;
      const btn=e.target.closest('button');
      if(!btn)return;
      if(btn.dataset.size!=null){update(btn.dataset.size);return;}
      const action=btn.dataset.move;
      if(!action)return;
      if(action==='raise_to'&&!amount.reportValidity())return;
      act(normalize({action,to:action==='raise_to'?amount.valueAsNumber:0}));
    };
    return true;
  }
  window.riverReview={mount,clear,closesOnCall,evaluateOriginal,showChoice};
})();
