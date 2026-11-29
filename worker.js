// 人狼GM - online worker (no chat feature by design)
// Rooms are handled by a Durable Object per room code.
// Only game actions travel over the network: join, start, night actions, votes.
// There is intentionally NO endpoint that accepts free-text messages.
const ROLE_DEFS = {
  wolf:{name:"人狼"}, madman:{name:"狂人"}, seer:{name:"占い師"},
  knight:{name:"騎士"}, medium:{name:"霊媒師"}, villager:{name:"村人"},
  fox:{name:"妖狐"}, haitoku:{name:"背徳者"}, fanatic:{name:"狂信者"},
  nekomata:{name:"猫又"}, teruteru:{name:"てるてる坊主"},
  hunter:{name:"ハンター"}, twins:{name:"共有者"}, dictator:{name:"独裁者"},
  god:{name:"神様"}, lover:{name:"恋人"}
};
const ROLE_KEYS = ["wolf","seer","knight","medium","madman","fanatic","fox","haitoku","nekomata","teruteru","hunter","twins","dictator","god","lover","villager"];
function defaultRoles(n){
  const wolves = n>=26?6:(n>=21?5:(n>=16?4:(n>=13?3:(n>=7?2:1))));
  const cfg = {wolf:wolves, seer:1, knight:n>=6?1:0, medium:n>=9?1:0, madman:n>=7?1:0, fox:0, haitoku:0, fanatic:0, nekomata:0, teruteru:0, hunter:0, twins:0, dictator:0, god:0, lover:0, villager:0};
  cfg.villager = n - (cfg.wolf+cfg.seer+cfg.knight+cfg.medium+cfg.madman);
  return cfg;
}
function shuffle(a){ for(let i=a.length-1;i>0;i--){ const j=Math.floor(Math.random()*(i+1)); [a[i],a[j]]=[a[j],a[i]]; } return a; }
function token(){ return crypto.randomUUID().replace(/-/g,""); }
function json(obj, status){ return new Response(JSON.stringify(obj), {status:status||200, headers:{"content-type":"application/json; charset=utf-8"}}); }

export class RoomDO {
  constructor(state, env){ this.state=state; this.env=env; this.data=null; }
  async load(){
    if(!this.data){ this.data = await this.state.storage.get("data") || null; }
    return this.data;
  }
  async save(){ await this.state.storage.put("data", this.data); }
  auth(body){
    const p = this.data && this.data.players.find(x=>x.id===body.pid);
    if(!p || p.token!==body.token) return null;
    return p;
  }
  alive(){ return this.data.players.filter(p=>p.alive); }
  wolves(){ return this.data.players.filter(p=>p.alive && p.role==="wolf"); }
  nonWolves(){ return this.data.players.filter(p=>p.alive && p.role!=="wolf"); }
  foxAlive(){ return this.data.players.some(p=>p.alive && p.role==="fox"); }
  killFoxFollowers(){
    // 背徳者は妖狐が死ぬと道連れで死ぬ
    const d=this.data, dead=[];
    if(!this.foxAlive()){
      d.players.filter(p=>p.alive && p.role==="haitoku").forEach(p=>{ p.alive=false; dead.push(p); });
    }
    return dead;
  }
  checkWin(){
    const w=this.wolves().length, v=this.nonWolves().length;
    if(this.data.phase==="lobby") return false;
    if(w===0 || w>=v){
      if(this.foxAlive()){ this.data.phase="end"; this.data.winner="fox"; this.data.endReason="ゲーム終了時に妖狐が生き残っていました。妖狐陣営の勝利です。"; }
      else if(this.data.players.some(p=>p.alive&&p.role==="god")){ this.data.phase="end"; this.data.winner="god"; this.data.endReason="ゲーム終了時に神様が生き残っていました。神様の単独勝利です。"; }
      else if(this.data.players.filter(p=>p.role==="lover").length===2 && this.data.players.filter(p=>p.role==="lover").every(p=>p.alive)){ this.data.phase="end"; this.data.winner="lover"; this.data.endReason="恋人2人が最後まで生き残りました。恋人ペアの勝利です。"; }
      else if(w===0){ this.data.phase="end"; this.data.winner="village"; this.data.endReason="人狼が全員いなくなりました。"; }
      else { this.data.phase="end"; this.data.winner="wolf"; this.data.endReason="人狼の数が村人側と同数以上になりました。"; }
      return true;
    }
    return false;
  }
  pickFirstWhite(){
    const d=this.data;
    const seer=d.players.find(p=>p.alive&&p.role==="seer");
    if(!seer) return null;
    const cand=d.players.filter(p=>p.alive && p.id!==seer.id && p.role!=="wolf");
    if(!cand.length) return null;
    return cand[Math.floor(Math.random()*cand.length)].id;
  }
  nightComplete(){
    const d=this.data, n=d.night;
    const wolfDone = d.day===1 ? true : (n.kill!==null || this.wolves().every(p=>p.left)); // 初日襲撃なし／人狼が全員退出したら進める
    const seer = d.players.find(p=>p.alive&&p.role==="seer");
    const seerDone = !seer || n.seerActed || seer.left;
    const knight = d.players.find(p=>p.alive&&p.role==="knight");
    const knightLegal = knight ? d.players.filter(p=>p.alive && p.id!==knight.id && p.id!==d.lastGuard).length : 0;
    const knightDone = !knight || d.day===1 || n.knightActed || knightLegal===0 || knight.left; // 初日守りなし＋守れる相手がいない場合は自動で完了（詰み防止）
    const neko = d.players.find(p=>p.alive&&p.role==="nekomata"&&!p.nekoUsed);
    const nekoDone = d.day===1 || !neko || !d.players.some(p=>!p.alive) || n.nekoActed || neko.left; // 初日の夜は占いだけ
    return wolfDone && seerDone && knightDone && nekoDone;
  }
  loverChain(deaths){
    const d=this.data;
    let added=true;
    while(added){
      added=false;
      for(const p of [...deaths]){
        if(p.role==="lover"){
          const partner=d.players.find(x=>x.role==="lover"&&x.id!==p.id);
          if(partner && partner.alive){ partner.alive=false; deaths.push(partner); added=true; d.publicLog.push("恋人の道連れで "+partner.name+" が死亡"); }
        }
      }
    }
    return deaths;
  }
  maybeHunter(deaths, sources, resume){
    const d=this.data;
    const h=deaths.find(p=>p.role==="hunter");
    if(h && sources.includes("attack") || h && sources.includes("execute") || h && sources.includes("dictate") || h && sources.includes("shot")){
      d.pendingHunter=h.id; d.hunterResume=resume; d.phase="hunterShot";
      d.publicLog.push("ハンター "+h.name+" が倒れたため、道連れの機会が発生した");
      return true;
    }
    return false;
  }
  async finishHunterShot(shooter, targetId){
    const d=this.data;
    let chained=null;
    if(targetId!==null && targetId!==undefined && targetId>=0){
      const tp=d.players[targetId];
      if(tp && tp.alive){
        tp.alive=false;
        const deaths=[tp];
        if(tp.role==="fox"){ this.killFoxFollowers().forEach(p=>deaths.push(p)); }
        this.loverChain(deaths);
        d.publicLog.push("ハンターの道連れで "+tp.name+" が死亡");
        if(d.hunterResume==="morning") d.morningMsg+=" さらに、ハンターの道連れで "+tp.name+" さんが死亡しました。";
        if(d.hunterResume==="voteResult") d.voteMsg+=" さらに、ハンターの道連れで "+tp.name+" さんが死亡しました。";
        if(tp.role==="hunter") chained=tp;
      }
    } else {
      d.publicLog.push("ハンターは道連れをしなかった");
    }
    if(chained){ d.pendingHunter=chained.id; d.phase="hunterShot"; return; }
    d.pendingHunter=null;
    d.phase=d.hunterResume||"morning";
    this.checkWin();
  }
  async resolveNight(){
    const d=this.data, n=d.night;
    const deaths=[];
    if(n.kill!==null && n.kill!==undefined){
      const victim=d.players[n.kill];
      if(victim.role==="fox"){ d.publicLog.push(d.day+"日目朝：襲撃があったが死者なし（妖狐は襲撃で死なない）"); }
      else if(n.guard===victim.id){ d.publicLog.push(d.day+"日目朝：襲撃は護衛で防がれた"); }
      else { victim.alive=false; deaths.push(victim); }
    }
    if(n.curseFox!==null && n.curseFox!==undefined){
      const fx=d.players[n.curseFox];
      if(fx && fx.alive){ fx.alive=false; deaths.push(fx); d.publicLog.push(d.day+"日目朝：妖狐が呪殺された"); }
    }
    const followers=this.killFoxFollowers();
    followers.forEach(p=>{ deaths.push(p); d.publicLog.push(d.day+"日目朝：背徳者が道連れで死亡"); });
    this.loverChain(deaths);
    let msg="";
    if(deaths.length) msg=deaths.map(p=>p.name+" さん").join("、")+"が無残な姿で発見されました。";
    else msg="昨晩は誰も死にませんでした。";
    if(n.revive!==null && n.revive!==undefined){
      const rv=d.players[n.revive];
      if(rv && !rv.alive){ rv.alive=true; msg+=" そして、"+rv.name+" さんが蘇生しました！"; d.publicLog.push(d.day+"日目朝：猫又が "+rv.name+" を蘇生"); if(d.after && d.after.parts[rv.id]) delete d.after.parts[rv.id]; }
    }
    d.morningMsg=msg;
    deaths.forEach(p=>d.publicLog.push(d.day+"日目朝："+p.name+" が死亡"));
    d.lastGuard = (n.guard===undefined? null:n.guard);
    d.phase="morning";
    const atkVictim = (n.kill!==null && n.kill!==undefined) ? d.players[n.kill] : null;
    if(!(atkVictim && atkVictim.role==="hunter" && deaths.includes(atkVictim) && this.maybeHunter(deaths,["attack"],"morning"))){
      this.checkWin();
    }
  }
  resolveVote(){
    const d=this.data, count={};
    Object.values(d.votes).forEach(t=>{ count[t]=(count[t]||0)+1; });
    let max=0; Object.values(count).forEach(c=>{ if(c>max)max=c; });
    const tops=Object.keys(count).filter(k=>count[k]===max).map(Number);
    const detail=this.alive().map(p=>p.name+"："+(count[p.id]||0)+"票").join("、");
    d.voteDetail=detail;
    if(tops.length>1){ d.voteMsg="同票のため、今日は処刑されませんでした。"; d.lastExecuted=null; d.publicLog.push(d.day+"日目：同票で処刑なし（"+detail+"）"); }
    else {
      const t=d.players[tops[0]]; t.alive=false; d.lastExecuted=t.id;
      d.voteMsg=t.name+" さんが処刑されました。";
      d.publicLog.push(d.day+"日目："+t.name+" が処刑（"+detail+"）");
      if(t.role==="teruteru"){
        d.phase="voteResult"; d.winner="teruteru"; d.endReason=t.name+"（てるてる坊主）が処刑されました。てるてる坊主の単独勝利です。";
        d.phase="end"; return;
      }
      if(t.role==="fox"){
        const fol=this.killFoxFollowers();
        if(fol.length){ d.voteMsg+=" さらに "+fol.map(p=>p.name).join("、")+" さんが死亡しました。"; d.publicLog.push(d.day+"日目：背徳者が道連れで死亡"); }
      }
      const lcDeaths=[t]; this.loverChain(lcDeaths);
      if(lcDeaths.length>1){ d.voteMsg+=" さらに恋人の "+lcDeaths.slice(1).map(p=>p.name).join("、")+" さんが道連れで死亡しました。"; }
      if(t.role==="hunter"){
        d.phase="voteResult";
        if(this.maybeHunter([t],["execute"],"voteResult")) return;
      }
      // medium result (private)
      const med=d.players.find(p=>p.role==="medium");
      if(med) d.mediumResult={forId:med.id, targetName:t.name, isWolf:t.role==="wolf", day:d.day};
    }
    d.phase="voteResult";
    this.checkWin();
  }
  ensureAfter(){
    if(!this.data.after) this.data.after={parts:{}, round:1, lastResult:""};
    return this.data.after;
  }
  afterPlaying(){ const a=this.ensureAfter(); return Object.keys(a.parts).filter(id=>a.parts[id].playing && a.parts[id].hp>0); }
  afterResolveCheck(){
    const d=this.data, a=this.ensureAfter();
    const playing=this.afterPlaying();
    if(playing.length<2) return;
    if(!playing.every(id=>a.parts[id].move)) return;
    // resolve one round (simultaneous)
    const lines=[];
    const dmg={};
    for(const id of playing){
      const mv=a.parts[id].move;
      if(mv.type==="attack" && mv.target!==undefined && a.parts[mv.target] && a.parts[mv.target].playing){
        if(a.parts[mv.target].move && a.parts[mv.target].move.type==="guard"){ lines.push(d.players[id].name+" の攻撃 → "+d.players[mv.target].name+" は防御した"); }
        else { dmg[mv.target]=(dmg[mv.target]||0)+1; lines.push(d.players[id].name+" の攻撃 → "+d.players[mv.target].name+" に1ダメージ"); }
      }
      if(mv.type==="guard") lines.push(d.players[id].name+" は防御している");
      if(mv.type==="heal") lines.push(d.players[id].name+" は回復しようとしている");
    }
    for(const id of Object.keys(dmg)){ a.parts[id].hp-=dmg[id]; }
    for(const id of playing){
      if(a.parts[id].move && a.parts[id].move.type==="heal" && a.parts[id].hp>0){ a.parts[id].hp=Math.min(3,a.parts[id].hp+1); }
    }
    for(const id of playing){
      if(a.parts[id].hp<=0){ a.parts[id].hp=0; lines.push("💀 "+d.players[id].name+" は倒れた"); }
    }
    for(const id of Object.keys(a.parts)) a.parts[id].move=null;
    a.round++;
    const remain=this.afterPlaying();
    if(remain.length<=1){
      if(remain.length===1){ const wid=remain[0]; a.parts[wid].wins=(a.parts[wid].wins||0)+1; lines.push("🏆 "+d.players[wid].name+" の勝ち！新しい試合を始めます"); }
      else lines.push("引き分け！新しい試合を始めます");
      for(const id of Object.keys(a.parts)){ a.parts[id].hp=3; a.parts[id].playing=true; a.parts[id].move=null; }
      a.round=1;
    }
    a.lastResult=lines.join("\n");
  }
  async syncRegistry(){
    const d=this.data; if(!d) return;
    try{
      const stub=this.env.REGISTRY.get(this.env.REGISTRY.idFromName("global"));
      const hostP=d.players.find(p=>p.id===d.hostId);
      await stub.fetch("https://registry/register",{method:"POST",headers:{"content-type":"application/json"},
        body:JSON.stringify({code:d.room, host:hostP?hostP.name:"", count:d.players.length, isPublic:!!d.isPublic, phase:d.phase})});
    }catch(e){}
  }
  view(me){
    const d=this.data;
    const v={
      room:d.room, phase:d.phase, day:d.day,
      players:d.players.map(p=>({id:p.id, name:p.name, alive:p.alive, host:p.id===d.hostId, left:!!p.left, idle:(!p.left && Date.now()-(p.lastSeen||0)>45000)})),
      meId: me?me.id:null, isHost: me? me.id===d.hostId:false,
      myAlive: me? me.alive:null,
      publicLog:d.publicLog, morningMsg:d.morningMsg||"", voteMsg:d.voteMsg||"", voteDetail:d.voteDetail||"",
      winner:d.winner||null, endReason:d.endReason||""
    };
    v.roleCfg = d.roleCfg || defaultRoles(d.players.length);
    if(me && d.phase!=="lobby"){
      v.myRole=me.role; v.myRoleName=ROLE_DEFS[me.role].name;
      if(me.role==="wolf") v.wolfMates=d.players.filter(p=>p.role==="wolf"&&p.id!==me.id).map(p=>p.name);
      if(me.role==="fanatic") v.wolfMates=d.players.filter(p=>p.role==="wolf").map(p=>p.name);
      if(me.role==="haitoku"){ const fx=d.players.find(p=>p.role==="fox"); v.foxName=fx?fx.name:null; }
      if(me.role==="twins"){ v.twinMates=d.players.filter(p=>p.role==="twins"&&p.id!==me.id).map(p=>p.name); }
      if(me.role==="lover"){ const lv=d.players.find(p=>p.role==="lover"&&p.id!==me.id); v.loverName=lv?lv.name:null; }
      if(me.role==="god"){ v.allRoles=d.players.map(p=>({name:p.name, role:ROLE_DEFS[p.role].name, alive:p.alive})); }
      if(d.seerResults && d.seerResults[me.id]) v.seerResult=d.seerResults[me.id];
      if(d.mediumResult && d.mediumResult.forId===me.id && me.role==="medium") v.mediumResult=d.mediumResult;
    }
    if(d.phase==="end"){ v.allRoles=d.players.map(p=>({name:p.name, role:ROLE_DEFS[p.role].name, alive:p.alive})); }
    if(me && !me.alive && d.phase!=="lobby" && d.phase!=="end"){
      const a=this.ensureAfter();
      const my=a.parts[me.id];
      v.after={
        joined: !!my, playing: my? !!my.playing:false, hp: my? my.hp:0, wins: my?(my.wins||0):0,
        myMove: my? (my.move? my.move.type:null):null,
        round: a.round, lastResult: a.lastResult||"",
        players: Object.keys(a.parts).map(id=>{ const p=d.players[id]; const ap=a.parts[id]; return {id:p.id, name:p.name, hp:ap.hp, playing:ap.playing, submitted:!!ap.move, wins:ap.wins||0, isMe:p.id===me.id}; })
      };
    }
    // 誰待ちか（夜は役職名だけ、投票は名前。役職の漏洩にならない範囲で表示）
    v.waitingFor=[];
    if(d.phase==="night" && d.night){
      const n=d.night;
      if(d.day>1 && n.kill===null && this.wolves().some(p=>!p.left)) v.waitingFor.push("人狼");
      const sr=d.players.find(p=>p.alive&&p.role==="seer");
      if(sr && !n.seerActed && !sr.left) v.waitingFor.push("占い師");
      const kn=d.players.find(p=>p.alive&&p.role==="knight");
      if(kn && d.day>1 && !n.knightActed && !kn.left) v.waitingFor.push("騎士");
      const nk=d.players.find(p=>p.alive&&p.role==="nekomata"&&!p.nekoUsed);
      if(nk && d.day>1 && !n.nekoActed && !nk.left && d.players.some(p=>!p.alive)) v.waitingFor.push("猫又");
    }
    if(d.phase==="voting"){
      v.waitingFor=this.alive().filter(p=>!p.left && d.votes[p.id]===undefined).map(p=>p.name);
    }
    // pending action for me
    v.action=null; v.acted=false; v.canAdvance=false;
    if(me && d.phase==="hunterShot"){
      if(me.id===d.pendingHunter) v.action={type:"hunter", title:"🏹 ハンター：道連れにする人を選んでください", targets:this.alive().filter(p=>p.id!==me.id).map(p=>({id:p.id,name:p.name}))};
      else v.waitInfo="ハンターが道連れを選んでいます…";
    }
    if(me && me.alive && d.phase==="discussion" && me.role==="dictator" && !me.dictUsed){
      v.action={type:"dictator", title:"👑 独裁者：正体を明かして議論を終わらせ、1人を追放できます（ゲーム中1回だけ）", targets:this.alive().filter(p=>p.id!==me.id).map(p=>({id:p.id,name:p.name}))};
    }
    if(me && me.alive){
      const n=d.night;
      if(d.phase==="night"){
        if(me.role==="wolf"){
          if(d.day===1){ v.acted=true; v.waitInfo="初日は襲撃できません（初日襲いなしルール）"; }
          else if(n.kill===null) v.action={type:"wolf", title:"🐺 襲撃する人を選んでください", targets:this.nonWolves().map(p=>({id:p.id,name:p.name}))};
          else { v.acted=true; v.waitInfo="今晩の襲撃先は "+d.players[n.kill].name+" です"; }
        } else if(me.role==="seer"){
          if(d.day===1){ v.acted=true; v.waitInfo="初日の占いはランダム白で、結果は自動で表示されています"; }
          else if(!n.seerActed) v.action={type:"seer", title:"🔮 占う人を選んでください", targets:this.alive().filter(p=>p.id!==me.id).map(p=>({id:p.id,name:p.name}))};
          else v.acted=true;
        } else if(me.role==="knight"){
          if(d.day===1){ v.acted=true; v.waitInfo="初日は護衛できません（初日守りなしルール）"; }
          else if(!n.knightActed) v.action={type:"knight", title:"🛡️ 護衛する人を選んでください", targets:this.alive().filter(p=>p.id!==me.id && p.id!==d.lastGuard).map(p=>({id:p.id,name:p.name}))};
          else v.acted=true;
        } else if(me.role==="nekomata"){
          const dead=d.players.filter(p=>!p.alive);
          if(!me.nekoUsed && dead.length && !n.nekoActed) v.action={type:"nekomata", title:"🐱 蘇生する人を選んでください（ゲーム中1回だけ・選ばなければスキップ扱い）", targets:dead.map(p=>({id:p.id,name:p.name}))};
          else v.acted=true;
        }
      } else if(d.phase==="voting"){
        if(d.votes[me.id]===undefined) v.action={type:"vote", title:"🗳️ 処刑したい人に投票", targets:this.alive().filter(p=>p.id!==me.id).map(p=>({id:p.id,name:p.name}))};
        else v.acted=true;
      }
    }
    if(me && me.id===d.hostId && ["night","morning","discussion","voting","voteResult","hunterShot"].includes(d.phase)) v.canAdvance=true;
    // progress hints
    if(d.phase==="night") v.waiting="夜の行動が終わるのを待っています…";
    if(d.phase==="voting") v.waiting="全員の投票を待っています（"+Object.keys(d.votes).length+"/"+this.alive().length+"）";
    return v;
  }
  async fetch(request){
    const url=new URL(request.url);
    const path=url.pathname.replace(/^\/api/,"");
    const body = request.method==="POST" ? await request.json().catch(()=>({})) : {};
    if(path==="/create"){
      const name=String(body.name||"").trim().slice(0,12);
      if(!name) return json({error:"名前を入れてください"},400);
      const pid=0;
      this.data={ room:url.searchParams.get("room")||"", hostId:pid, phase:"lobby", day:0,
        players:[{id:pid,name,token:token(),role:null,alive:true,lastSeen:Date.now()}],
        night:null, votes:{}, publicLog:["部屋が作られました"], seerResults:{}, mediumResult:null, roleCfg:null,
        lastGuard:null, lastExecuted:null, morningMsg:"", voteMsg:"", voteDetail:"", winner:null, endReason:"", isPublic: body.public!==false, lastReg:0, after:null };
      await this.save();
      await this.syncRegistry();
      return json({room:this.data.room, pid, token:this.data.players[0].token});
    }
    await this.load();
    if(!this.data) return json({error:"部屋が見つかりません"},404);
    if(path==="/join"){
      if(this.data.phase!=="lobby") return json({error:"ゲームは既に始まっています"},400);
      const name=String(body.name||"").trim().slice(0,12);
      if(!name) return json({error:"名前を入れてください"},400);
      if(this.data.players.some(p=>p.name===name)) return json({error:"同じ名前の人がいます"},400);
      if(this.data.players.length>=30) return json({error:"部屋が満員です（最大30人）"},400);
      const pid=Math.max(...this.data.players.map(p=>p.id))+1;
      const tk=token();
      this.data.players.push({id:pid,name,token:tk,role:null,alive:true,lastSeen:Date.now()});
      this.data.publicLog.push(name+" が参加しました");
      await this.save();
      await this.syncRegistry();
      return json({room:this.data.room, pid, token:tk});
    }
    if(path==="/state"){
      const me=this.auth({pid:Number(url.searchParams.get("pid")), token:url.searchParams.get("token")});
      if(!me) return json({error:"認証エラー。再参加してください"},401);
      let dirty=false;
      if(me.left){ me.left=false; this.data.publicLog.push(me.name+" さんが戻ってきました"); dirty=true; }
      if(Date.now()-(me.lastSeen||0)>15000){ me.lastSeen=Date.now(); dirty=true; }
      if(this.data.phase==="lobby" && this.data.isPublic && Date.now()-(this.data.lastReg||0)>60000){ this.data.lastReg=Date.now(); await this.syncRegistry(); }
      // ホストが90秒以上応答なしなら、最近まで応答していた人にホストを自動で移す
      const hostP=this.data.players.find(p=>p.id===this.data.hostId);
      if(hostP && Date.now()-(hostP.lastSeen||0)>90000 && this.data.players.length>1){
        const cand=this.data.players.filter(p=>p.id!==hostP.id).sort((a,b)=>(b.lastSeen||0)-(a.lastSeen||0))[0];
        if(cand && Date.now()-(cand.lastSeen||0)<=90000){
          this.data.hostId=cand.id;
          this.data.publicLog.push("ホストが応答しなくなったため、"+cand.name+" さんがホストになりました");
          dirty=true;
        }
      }
      if(dirty) await this.save();
      return json(this.view(me));
    }
    // everything below needs auth in body
    const me=this.auth(body);
    if(!me) return json({error:"認証エラー"},401);
    me.lastSeen=Date.now();
    if(path==="/config"){
      if(me.id!==this.data.hostId) return json({error:"ホストだけが役職を変更できます"},403);
      if(this.data.phase!=="lobby") return json({error:"開始後は変更できません"},400);
      const cfg={};
      ROLE_KEYS.forEach(k=>{ const v=Math.max(0,Math.min(30,parseInt(body.cfg&&body.cfg[k],10)||0)); cfg[k]=v; });
      this.data.roleCfg=cfg;
      await this.save();
      return json(this.view(me));
    }
    if(path==="/start"){
      if(me.id!==this.data.hostId) return json({error:"ホストだけが開始できます"},403);
      if(this.data.phase!=="lobby") return json({error:"開始済みです"},400);
      const n=this.data.players.length;
      if(n<4) return json({error:"4人以上必要です"},400);
      const cfg=this.data.roleCfg || defaultRoles(n);
      const cfgTotal=ROLE_KEYS.reduce((a,k)=>a+(cfg[k]||0),0);
      if(cfgTotal!==n) return json({error:"役職の合計（"+cfgTotal+"）が人数（"+n+"）と一致していません"},400);
      if(!cfg.wolf) return json({error:"人狼が0人です"},400);
      if(cfg.twins===1) return json({error:"共有者は2人以上必要です"},400);
      if(cfg.lover===1 || cfg.lover>2) return json({error:"恋人はちょうど2人必要です"},400);
      const deck=[]; Object.keys(cfg).forEach(k=>{ for(let i=0;i<cfg[k];i++) deck.push(k); });
      shuffle(deck);
      this.data.players.forEach((p,i)=>{ p.role=deck[i]; p.alive=true; });
      this.data.day=1; this.data.phase="night";
      this.data.night={kill:null, guard:null, seerActed:false, knightActed:false, nekoActed:false, revive:null, curseFox:null, firstWhite:null};
      this.data.night.firstWhite=this.pickFirstWhite();
      // 初日占いはランダム白を自動表示：開始時点で占い師へ結果を渡し、初日の夜はそのまま朝へ進める（ボタン操作なし）
      {
        const seer=this.data.players.find(p=>p.role==="seer");
        const fw=this.data.players[this.data.night.firstWhite];
        if(seer && fw){
          this.data.night.seerActed=true;
          this.data.seerResults[seer.id]={targetName:fw.name, isWolf:false, day:1};
          if(fw.role==="fox") this.data.night.curseFox=fw.id;
        }
        if(this.nightComplete()) await this.resolveNight();
      }
      await this.syncRegistry();
      this.data.publicLog.push("ゲーム開始："+n+"人（"+ROLE_KEYS.filter(k=>cfg[k]).map(k=>ROLE_DEFS[k].name+"×"+cfg[k]).join(" ")+"）");
      await this.save();
      return json(this.view(me));
    }
    if(path==="/night"){
      const d=this.data;
      if(d.phase!=="night" || !me.alive) return json({error:"今は夜の行動はできません"},400);
      const target=Number(body.target); const tp=d.players[target];
      if(d.day===1 && me.role!=="seer") return json({error:"初日の夜は占いだけです"},400);
      if(me.role==="seer" && d.day===1){
        if(target!==-2) return json({error:"初日の占いはランダム白です"},400);
        if(d.night.seerActed) return json({error:"占い済みです"},400);
        const fw=d.players[d.night.firstWhite];
        if(!fw) return json({error:"ランダム白の対象がいません"},400);
        d.night.seerActed=true;
        d.seerResults[me.id]={targetName:fw.name, isWolf:false, day:1};
        if(fw.role==="fox") d.night.curseFox=fw.id;
        if(this.nightComplete()) await this.resolveNight();
        await this.save();
        return json(this.view(me));
      }
      if(me.role==="knight" && target===-1){
        if(d.night.knightActed) return json({error:"行動済みです"},400);
        d.night.knightActed=true; d.night.guard=null; // 護衛しない
        if(this.nightComplete()) await this.resolveNight();
        await this.save();
        return json(this.view(me));
      }
      if(me.role==="nekomata" && target===-1){
        if(d.night.nekoActed) return json({error:"行動済みです"},400);
        d.night.nekoActed=true; // 蘇生しない（能力は温存）
        if(this.nightComplete()) await this.resolveNight();
        await this.save();
        return json(this.view(me));
      }
      if(!tp || tp.id===me.id) return json({error:"対象が不正です"},400);
      if(me.role!=="nekomata" && !tp.alive) return json({error:"対象が不正です"},400);
      if(me.role==="wolf"){
        if(d.day===1) return json({error:"初日は襲撃できません"},400);
        if(d.night.kill!==null) return json({error:"襲撃先は決定済みです"},400);
        if(tp.role==="wolf") return json({error:"人狼は襲撃できません"},400);
        d.night.kill=target;
      } else if(me.role==="seer"){
        if(d.night.seerActed) return json({error:"占い済みです"},400);
        d.night.seerActed=true;
        d.seerResults[me.id]={targetName:tp.name, isWolf:tp.role==="wolf", day:d.day};
        if(tp.role==="fox") d.night.curseFox=tp.id; // 妖狐は占われると呪殺される（占い師には「人狼ではない」と出る）
      } else if(me.role==="nekomata"){
        if(me.nekoUsed || d.night.nekoActed) return json({error:"蘇生は使えません"},400);
        if(tp.alive) return json({error:"死んだ人だけ蘇生できます"},400);
        d.night.nekoActed=true; d.night.revive=target; me.nekoUsed=true;
      } else if(me.role==="knight"){
        if(d.day===1) return json({error:"初日は護衛できません"},400);
        if(d.night.knightActed) return json({error:"護衛済みです"},400);
        if(d.lastGuard===target) return json({error:"同じ人を2晩連続では護衛できません"},400);
        d.night.knightActed=true; d.night.guard=target;
      } else return json({error:"あなたの役職に夜の行動はありません"},400);
      if(this.nightComplete()) await this.resolveNight();
      await this.save();
      return json(this.view(me));
    }
    if(path==="/vote"){
      const d=this.data;
      if(d.phase!=="voting" || !me.alive) return json({error:"今は投票できません"},400);
      if(d.votes[me.id]!==undefined) return json({error:"投票済みです"},400);
      const target=Number(body.target); const tp=d.players[target];
      if(!tp || !tp.alive || tp.id===me.id) return json({error:"対象が不正です"},400);
      d.votes[me.id]=target;
      if(Object.keys(d.votes).length>=this.alive().filter(p=>!p.left).length) this.resolveVote();
      await this.save();
      return json(this.view(me));
    }
    if(path==="/hunter"){
      const d=this.data;
      if(d.phase!=="hunterShot") return json({error:"今は道連れできません"},400);
      const target=Number(body.target);
      const isPendingHost = me.id===d.hostId && me.id!==d.pendingHunter;
      if(me.id!==d.pendingHunter && !isPendingHost) return json({error:"ハンターだけが選べます"},403);
      if(me.id!==d.pendingHunter && target!==-1) return json({error:"ホストはスキップだけできます"},403);
      const shooter=d.players[d.pendingHunter];
      await this.finishHunterShot(shooter, target);
      await this.save();
      return json(this.view(me));
    }
    if(path==="/dictate"){
      const d=this.data;
      if(d.phase!=="discussion" || !me.alive) return json({error:"今は独裁できません"},400);
      if(me.role!=="dictator" || me.dictUsed) return json({error:"独裁は使えません"},400);
      const target=Number(body.target); const tp=d.players[target];
      if(!tp || !tp.alive || tp.id===me.id) return json({error:"対象が不正です"},400);
      me.dictUsed=true;
      tp.alive=false;
      const deaths=[tp];
      if(tp.role==="fox"){ this.killFoxFollowers().forEach(p=>deaths.push(p)); }
      this.loverChain(deaths);
      d.publicLog.push("👑 "+me.name+" が独裁者として正体を明かし、"+tp.name+" を追放した");
      d.voteDetail=me.name+"（独裁者）の独断で追放";
      d.voteMsg=tp.name+" さんが独裁者によって追放されました。";
      if(deaths.length>1) d.voteMsg+=" さらに "+deaths.slice(1).map(p=>p.name).join("、")+" さんが死亡しました。";
      const med=d.players.find(p=>p.role==="medium");
      if(med) d.mediumResult={forId:med.id, targetName:tp.name, isWolf:tp.role==="wolf", day:d.day};
      d.phase="voteResult";
      if(tp.role==="hunter"){ if(this.maybeHunter([tp],["dictate"],"voteResult")){ await this.save(); return json(this.view(me)); } }
      this.checkWin();
      await this.save();
      return json(this.view(me));
    }
    if(path==="/afterlife"){
      const d=this.data;
      if(me.alive || d.phase==="lobby" || d.phase==="end") return json({error:"霊界バトルは死亡中だけ参加できます"},400);
      const a=this.ensureAfter();
      const act=body.action;
      if(act==="join"){
        if(!a.parts[me.id]){
          const playingNow=this.afterPlaying();
          const midMatch = a.round>1 || playingNow.some(id=>a.parts[id].move || a.parts[id].hp<3);
          a.parts[me.id]={hp: midMatch?0:3, playing: !midMatch, move:null, wins:0};
          if(midMatch) a.lastResult=me.name+" が霊界に来ました（次の試合から参加）";
        }
      } else if(act==="leave"){
        delete a.parts[me.id];
        this.afterResolveCheck();
      } else if(act==="move"){
        const my=a.parts[me.id];
        if(!my || !my.playing || my.hp<=0) return json({error:"今は行動できません"},400);
        if(my.move) return json({error:"選択済みです"},400);
        const mv=String(body.move||"");
        if(mv==="attack"){
          const tp=d.players[Number(body.target)];
          const tpart=tp && a.parts[tp.id];
          if(!tp || tp.id===me.id || !tpart || !tpart.playing || tpart.hp<=0) return json({error:"攻撃相手が不正です"},400);
          my.move={type:"attack", target:tp.id};
        } else if(mv==="guard" || mv==="heal"){
          my.move={type:mv};
        } else return json({error:"行動が不正です"},400);
        this.afterResolveCheck();
      } else return json({error:"不明な操作です"},400);
      await this.save();
      return json(this.view(me));
    }
    if(path==="/advance"){
      const d=this.data;
      if(me.id!==d.hostId) return json({error:"ホストだけが進められます"},403);
      if(d.phase==="morning"){ d.phase="discussion"; }
      else if(d.phase==="discussion"){ d.phase="voting"; d.votes={}; }
      else if(d.phase==="voting"){ this.resolveVote(); }
      else if(d.phase==="night"){ await this.resolveNight(); }
      else if(d.phase==="hunterShot"){ await this.finishHunterShot(d.players[d.pendingHunter], -1); }
      else if(d.phase==="voteResult"){
        d.day++; d.phase="night"; d.night={kill:null, guard:null, seerActed:false, knightActed:false, nekoActed:false, revive:null, curseFox:null}; d.voteMsg=""; d.voteDetail="";
      } else return json({error:"今は進められません"},400);
      await this.save();
      await this.syncRegistry();
      return json(this.view(me));
    }
    if(path==="/leave"){
      const d=this.data;
      if(d.phase==="lobby"){
        const wasHost = me.id===d.hostId;
        d.players=d.players.filter(p=>p.id!==me.id);
        d.publicLog.push(me.name+" さんが退出しました");
        if(wasHost && d.players.length){ d.hostId=d.players[0].id; d.publicLog.push(d.players[0].name+" さんがホストになりました"); }
        await this.save();
        await this.syncRegistry();
        return json({ok:true});
      }
      if(!me.left){
        me.left=true; me.leftAt=Date.now();
        if(this.data.after && this.data.after.parts[me.id]){ delete this.data.after.parts[me.id]; this.afterResolveCheck(); }
        d.publicLog.push(me.name+" さんが退出しました");
        if(me.id===d.hostId){
          const cand=d.players.filter(p=>p.id!==me.id && !p.left).sort((a,b)=>((b.alive?1:0)-(a.alive?1:0)) || ((b.lastSeen||0)-(a.lastSeen||0)))[0];
          if(cand){ d.hostId=cand.id; d.publicLog.push(cand.name+" さんがホストになりました"); }
        }
        if(d.phase==="hunterShot" && d.pendingHunter===me.id) await this.finishHunterShot(me, -1);
        if(d.phase==="night" && this.nightComplete()) await this.resolveNight();
        if(d.phase==="voting" && Object.keys(d.votes).length>=this.alive().filter(p=>!p.left).length && Object.keys(d.votes).length>0) this.resolveVote();
        await this.save();
        await this.syncRegistry();
      }
      return json({ok:true});
    }
    return json({error:"not found"},404);
  }
}

export class RegistryDO {
  constructor(state, env){ this.state=state; this.env=env; }
  async fetch(request){
    const url=new URL(request.url);
    let rooms = await this.state.storage.get("rooms") || {};
    if(url.pathname==="/register"){
      const b=await request.json().catch(()=>({}));
      if(b.isPublic && b.phase==="lobby" && b.count>0 && b.code){
        rooms[b.code]={code:b.code, host:b.host||"", count:b.count, updatedAt:Date.now()};
      } else if(b.code){ delete rooms[b.code]; }
      await this.state.storage.put("rooms", rooms);
      return json({ok:true});
    }
    if(url.pathname==="/list"){
      const q=(url.searchParams.get("q")||"").toLowerCase();
      const now=Date.now();
      const list=Object.values(rooms)
        .filter(r=>now-r.updatedAt<15*60*1000)
        .filter(r=>!q || r.host.toLowerCase().includes(q) || r.code.toLowerCase().includes(q))
        .sort((a,b)=>b.updatedAt-a.updatedAt)
        .slice(0,30)
        .map(r=>({code:r.code, host:r.host, count:r.count}));
      return json({rooms:list});
    }
    return json({error:"not found"},404);
  }
}

const CODE_CHARS="ABCDEFGHJKMNPQRSTUVWXYZ23456789";
function makeCode(){
  let s=""; const a=new Uint8Array(4); crypto.getRandomValues(a);
  a.forEach(b=>{ s+=CODE_CHARS[b%CODE_CHARS.length]; });
  return s;
}
export default {
  async fetch(request, env){
    const url=new URL(request.url);
    if(url.pathname==="/api/rooms"){
      const stub=env.REGISTRY.get(env.REGISTRY.idFromName("global"));
      const fwd=new URL(url.toString()); fwd.pathname="/list";
      return stub.fetch(fwd.toString());
    }
    if(url.pathname.startsWith("/api/")){
      let room=(url.searchParams.get("room")||"").toUpperCase();
      let bodyRoom=null;
      if(request.method==="POST"){
        try{ const clone=request.clone(); const b=await clone.json(); bodyRoom=(b.room||"").toUpperCase()||null; }catch(e){}
      }
      if(url.pathname==="/api/create" && !room){ room=makeCode(); }
      room = room || bodyRoom || "";
      if(!room) return json({error:"部屋コードが必要です"},400);
      const id=env.ROOMS.idFromName(room);
      const stub=env.ROOMS.get(id);
      const fwd=new URL(url.toString()); fwd.searchParams.set("room", room);
      return stub.fetch(new Request(fwd.toString(), request));
    }
    return env.ASSETS.fetch(request);
  }
};
