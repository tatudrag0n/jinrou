// 人狼GM - online worker
// Rooms are handled by a Durable Object per room code.
// Game actions (join, start, night actions, votes) plus in-room chat.
// Chat channels: village (全体・昼とロビーのみ生存者が送信可),
// wolf (人狼・夜のみ), dead (霊界・死者のみ). 収益ゼロ運営が前提。
const ROLE_DEFS = {
  wolf:{name:"人狼"}, ookami:{name:"大狼"}, madman:{name:"狂人"}, seer:{name:"占い師"}, sage:{name:"賢者"},
  knight:{name:"騎士"}, medium:{name:"霊媒師"}, villager:{name:"村人"},
  fox:{name:"妖狐"}, haitoku:{name:"背徳者"}, fanatic:{name:"狂信者"},
  nekomata:{name:"猫又"}, teruteru:{name:"てるてる坊主"},
  hunter:{name:"ハンター"}, twins:{name:"共有者"}, dictator:{name:"独裁者"},
  god:{name:"神様"}, lover:{name:"恋人"}
};
const ROLE_KEYS = ["wolf","ookami","seer","sage","knight","medium","madman","fanatic","fox","haitoku","nekomata","teruteru","hunter","twins","dictator","god","lover","villager"];
function defaultRoles(n){
  const wolves = n>=26?6:(n>=21?5:(n>=16?4:(n>=13?3:(n>=7?2:1))));
  const cfg = {wolf:wolves, ookami:0, seer:1, sage:0, knight:n>=6?1:0, medium:n>=9?1:0, madman:n>=7?1:0, fox:0, haitoku:0, fanatic:0, nekomata:0, teruteru:0, hunter:0, twins:0, dictator:0, god:0, lover:0, villager:0};
  cfg.villager = Math.max(0, n - (cfg.wolf+cfg.seer+cfg.knight+cfg.medium+cfg.madman));
  return cfg;
}
function shuffle(a){ for(let i=a.length-1;i>0;i--){ const j=Math.floor(Math.random()*(i+1)); [a[i],a[j]]=[a[j],a[i]]; } return a; }
function token(){ return crypto.randomUUID().replace(/-/g,""); }

// ===== チャット検閲 =====
// 方針: 暴言・差別・性的表現はサーバー側で伏せ字化（全員に同じ文面が届く）。
// 電話番号・メール・URLは個人情報/外部誘導として送信自体をブロックし理由を返す。
// ゲーム進行語（殺す・吊る・噛む・処刑など）は対象にしない。
const NG_WORDS=[
  // 暴言・脅迫
  "死ね","しねよ","くたばれ","消えろ","うせろ","ぶっ殺す","殺してやる","てめえ","てめぇ","きさま","貴様",
  "ふざけんな","ざけんな","くそが","くそやろう","ばかやろう","馬鹿野郎","あほんだら","どあほ","うんこ",
  // 差別表現
  "きちがい","気違い","きちげえ","めくら","つんぼ","ちんば","黒んぼ","くろんぼ","土人","ひにん","非人","ニガー",
  // 性的表現・勧誘
  "ちんこ","ちんぽ","まんこ","おまんこ","きんたま","金玉","陰茎","陰部","包茎","射精","自慰","おなにー",
  "せっくす","強姦","れいぷ","童貞","処女","売春","援交","ぱぱかつ","ままかつ","出会い系","おっぱい","へんたい","変態","ちかん","痴漢","すけべ",
  // 自殺の煽り
  "自殺しろ","首を吊れ","りすとかっと",
];
const NG_EXACT=["エロ"]; // かな変換すると「増えろ」等に誤爆するため表記固定
const NG_EN=["fuck","fucking","shit","bitch","bastard","asshole","dick","pussy","cunt","whore","slut","porn","nigger","nigga","faggot","retard"];
const SMALL_KANA={"ぁ":"あ","ぃ":"い","ぅ":"う","ぇ":"え","ぉ":"お","ゃ":"や","ゅ":"ゆ","ょ":"よ","っ":"つ","ゎ":"わ"};
function ngPattern(word){
  const parts=[...word].map(ch=>{
    let cls=ch.replace(/[.*+?^${}()|[\]\\]/g,"\\$&");
    const code=ch.codePointAt(0);
    if(code>=0x3041&&code<=0x3096){ // ひらがな→カタカナ・小書きも許容
      const kata=String.fromCodePoint(code+0x60);
      const small=Object.keys(SMALL_KANA).find(k=>SMALL_KANA[k]===ch);
      cls="["+ch+kata+(small||"")+"]";
    }
    return cls;
  });
  return new RegExp(parts.join("[\\s・._\\-ー~]*"),"gi");
}
const NG_REGEXES=[/[しシ][\s・._\-~]+[ねネ]/g, // 「し・ね」等の区切り回避（「もしね」誤爆回避のため区切り必須）
  ...NG_WORDS.map(ngPattern),
  ...NG_EXACT.map(w=>new RegExp(w,"g")),
  ...NG_EN.map(w=>new RegExp("\\b"+w+"\\b","gi"))];
function censorText(text){
  let out=String(text).normalize("NFKC"), hit=false;
  for(const re of NG_REGEXES){ re.lastIndex=0; if(re.test(out)){ hit=true; re.lastIndex=0; out=out.replace(re,"＊＊＊"); } }
  return {text:out, censored:hit};
}
function hasPersonalInfo(text){
  const t=String(text).normalize("NFKC");
  if(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.test(t)) return true; // メール
  if(/(https?:\/\/|www\.)[^\s]+/i.test(t)) return true; // URL
  if(/\b[a-z0-9-]+\.(com|net|org|jp|io|gg|me|tv|xyz|info|site|online)\b/i.test(t)) return true; // スキームなしドメイン
  if(/(?:\+81[-\s]?|0)(?:\d[-\s]?){8,9}\d/.test(t)) return true; // 電話番号（0始まり10〜11桁）
  return false;
}
function nameAllowed(name){ return !hasPersonalInfo(name) && !censorText(name).censored; }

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
  wolves(){ return this.data.players.filter(p=>p.alive && (p.role==="wolf" || p.role==="ookami")); }
  nonWolves(){ return this.data.players.filter(p=>p.alive && p.role!=="wolf" && p.role!=="ookami"); }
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
  gone(p){ return !!p.left || (Date.now()-(p.lastSeen||0)>60000); } // 退出 or 60秒応答なし（ブラウザを閉じた等）
  isWolfRole(p){ return p && (p.role==="wolf" || p.role==="ookami"); }
  // チャット: 閲覧可否。全体は全員、人狼は人狼のみ（終了後は公開）、霊界は死者のみ（終了後は公開）
  canSeeChat(me, m){
    if(!me) return false;
    if(m.ch==="village") return true;
    if(this.data.phase==="end") return true;
    if(m.ch==="wolf") return this.isWolfRole(me);
    if(m.ch==="dead") return !me.alive && this.data.phase!=="lobby";
    return false;
  }
  // チャット: 送信可否と理由。夜・投票中は全体チャット沈黙、死者は全体に書けない（情報漏洩防止）
  chatSendCheck(me, ch){
    const d=this.data;
    if(ch==="village"){
      if(d.phase==="end") return {ok:true};
      if(!me.alive && d.phase!=="lobby") return {ok:false, reason:"死亡中は全体チャットに書き込めません（霊界チャットを使ってください）"};
      if(["lobby","morning","discussion","voteResult"].includes(d.phase)) return {ok:true};
      if(d.phase==="night") return {ok:false, reason:"夜は全体チャットで話せません"};
      if(d.phase==="voting") return {ok:false, reason:"投票中は全体チャットで話せません"};
      return {ok:false, reason:"今は全体チャットで話せません"};
    }
    if(ch==="wolf"){
      if(!this.isWolfRole(me)) return {ok:false, reason:"人狼チャットは人狼だけが使えます"};
      if(!me.alive) return {ok:false, reason:"死亡中は人狼チャットに書き込めません"};
      if(d.phase!=="night") return {ok:false, reason:"人狼チャットは夜だけ使えます"};
      return {ok:true};
    }
    if(ch==="dead"){
      if(d.phase==="lobby") return {ok:false, reason:"霊界チャットはゲーム開始後です"};
      if(me.alive && d.phase!=="end") return {ok:false, reason:"霊界チャットは死者だけが使えます"};
      return {ok:true};
    }
    return {ok:false, reason:"チャンネルが不正です"};
  }
  chatChannels(me){
    const d=this.data, out=[];
    const defs=[["village","💬 全体"],["wolf","🐺 人狼"],["dead","👻 霊界"]];
    for(const [id,label] of defs){
      // 見えないチャンネルはタブ自体を出さない（人狼タブの有無で役職が漏れないよう、終了後は全員に公開）
      const visible = id==="village" || d.phase==="end" || (id==="wolf" && this.isWolfRole(me)) || (id==="dead" && !me.alive && d.phase!=="lobby");
      if(!visible) continue;
      const chk=this.chatSendCheck(me,id);
      out.push({id,label,canSend:chk.ok,note:chk.ok?"":chk.reason});
    }
    return out;
  }
  broadcastChat(m){ this.broadcastChatEvent(m,{type:"chat", message:m}); }
  broadcastChatEvent(m, payload){
    const msg=JSON.stringify(payload);
    for(const ws of this.state.getWebSockets()){
      const pid=Number(this.state.getTags(ws)[0]);
      const p=this.data.players.find(x=>x.id===pid);
      if(p && this.canSeeChat(p,m)){ try{ ws.send(msg); }catch(e){} }
    }
  }
  recordSeer(seerId, entry){ const d=this.data; d.seerResults[seerId]=entry; d.seerHistory=d.seerHistory||{}; (d.seerHistory[seerId]=d.seerHistory[seerId]||[]).push(entry); }
  recordSage(sageId, entry){ const d=this.data; d.sageResults=d.sageResults||{}; d.sageResults[sageId]=entry; d.sageHistory=d.sageHistory||{}; (d.sageHistory[sageId]=d.sageHistory[sageId]||[]).push(entry); }
  recordMedium(entry){ const d=this.data; d.mediumHistory=d.mediumHistory||{}; d.players.filter(p=>p.role==="medium").forEach(m=>{ (d.mediumHistory[m.id]=d.mediumHistory[m.id]||[]).push(entry); }); const med=d.players.find(p=>p.role==="medium"); if(med) d.mediumResult={forId:med.id, targetName:entry.targetName, isWolf:entry.isWolf, day:entry.day}; }
  nightComplete(){
    const d=this.data, n=d.night;
    const wolfDone = d.day===1 ? true : (n.kill!==null || this.wolves().every(p=>this.gone(p)));
    const seer = d.players.find(p=>p.alive&&p.role==="seer");
    const seerDone = !seer || n.seerActed || this.gone(seer);
    const knight = d.players.find(p=>p.alive&&p.role==="knight");
    const knightLegal = knight ? d.players.filter(p=>p.alive && p.id!==knight.id && (d.knightStreak || p.id!==d.lastGuard)).length : 0;
    const knightDone = !knight || d.day===1 || n.knightActed || knightLegal===0 || this.gone(knight);
    const neko = d.players.find(p=>p.alive&&p.role==="nekomata"&&!p.nekoUsed);
    const nekoDone = d.day===1 || !neko || !d.players.some(p=>!p.alive) || n.nekoActed || this.gone(neko);
    const sage = d.players.find(p=>p.alive&&p.role==="sage");
    const sageDone = !sage || d.day===1 || n.sageActed || this.gone(sage);
    return wolfDone && seerDone && knightDone && nekoDone && sageDone;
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
      d.pendingHunter=h.id; d.hunterResume=resume; d.phase="hunterShot"; d.shotEndsAt=Date.now()+60000;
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
    if(chained){ d.pendingHunter=chained.id; d.phase="hunterShot"; d.shotEndsAt=Date.now()+60000; return; }
    d.pendingHunter=null; d.shotEndsAt=null;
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
    // 孤独死：前の日に投票の操作をしなかった生存者は翌朝に死ぬ
    const lonely=[];
    (d.noVote||[]).forEach(id=>{ const p=d.players[id]; if(p && p.alive && !deaths.includes(p)){ p.alive=false; deaths.push(p); lonely.push(p); } });
    d.noVote=[];
    const followers=this.killFoxFollowers();
    followers.forEach(p=>{ deaths.push(p); d.publicLog.push(d.day+"日目朝：背徳者が道連れで死亡"); });
    this.loverChain(deaths);
    let msg="";
    const normalDeaths=deaths.filter(p=>!lonely.includes(p));
    if(normalDeaths.length) msg=normalDeaths.map(p=>p.name+" さん").join("、")+"が無残な姿で発見されました。";
    else if(!lonely.length) msg="昨晩は誰も死にませんでした。";
    lonely.forEach(p=>{ msg+=" "+p.name+" さんが孤独死しました（前日に操作がありませんでした）。"; d.publicLog.push(d.day+"日目朝："+p.name+" が孤独死"); });
    if(n.revive!==null && n.revive!==undefined){
      const rv=d.players[n.revive];
      if(rv && !rv.alive){ rv.alive=true; msg+=" そして、"+rv.name+" さんが蘇生しました！"; d.publicLog.push(d.day+"日目朝：猫又が "+rv.name+" を蘇生"); }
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
    let abstain=0;
    Object.values(d.votes).forEach(t=>{ if(t===-1){ abstain++; } else { count[t]=(count[t]||0)+1; } });
    this.alive().forEach(p=>{ if(d.votes[p.id]===undefined){ abstain++; (d.noVote=d.noVote||[]).push(p.id); } }); // 未投票も投票スキップとして数え、操作なしとして記録（翌朝に孤独死）
    const totalCast=Object.values(count).reduce((a,c)=>a+c,0)+abstain;
    let max=0; Object.values(count).forEach(c=>{ if(c>max)max=c; });
    const tops=Object.keys(count).filter(k=>count[k]===max).map(Number);
    let detail=this.alive().map(p=>p.name+"："+(count[p.id]||0)+"票").join("、");
    if(abstain>0) detail+="、投票スキップ："+abstain+"票";
    d.voteDetail=detail;
    if(abstain*2>totalCast){ d.voteMsg="投票スキップが過半数（"+abstain+"／"+totalCast+"票）のため、今日は処刑されませんでした。"; d.lastExecuted=null; d.publicLog.push(d.day+"日目：投票スキップが過半数で処刑なし（"+detail+"）"); d.noVote=[]; }
    else if(tops.length===0){ d.voteMsg="全員が投票スキップのため、今日は処刑されませんでした。"; d.lastExecuted=null; d.publicLog.push(d.day+"日目：全員投票スキップで処刑なし（"+detail+"）"); d.noVote=[]; }
    else if(tops.length>1){ d.voteMsg="同票のため、今日は処刑されませんでした。"; d.lastExecuted=null; d.publicLog.push(d.day+"日目：同票で処刑なし（"+detail+"）"); }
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
      this.recordMedium({targetName:t.name, isWolf:t.role==="wolf", day:d.day});
    }
    d.phase="voteResult";
    this.checkWin();
  }
  arenaInit(){
    if(this.arena) return this.arena;
    const wins=(this.data && this.data.afterWins) || {};
    this.arena={ players:{}, orbs:[], ticksLeft:900, phase:"playing", endTicks:0, winnerMsg:"", wins:Object.assign({}, wins), tick:0, W:640, H:480 };
    for(let i=0;i<30;i++) this.arenaSpawnOrb();
    return this.arena;
  }
  arenaSpawnOrb(){
    const a=this.arena; if(!a) return;
    a.orbs.push([Math.floor(Math.random()*a.W), Math.floor(Math.random()*a.H)]);
  }
  arenaSpawnPoint(idx){
    const pts=[[60,60,0.6],[580,60,Math.PI-0.6],[60,420,Math.PI+2.6],[580,420,Math.PI+0.6],[320,50,Math.PI/2],[320,430,-Math.PI/2],[60,240,0],[580,240,Math.PI]];
    return pts[idx%pts.length];
  }
  arenaMakeSnake(name, color, idx){
    const sp=this.arenaSpawnPoint(idx);
    return { x:sp[0], y:sp[1], angle:sp[2], targetAngle:sp[2], trail:[[sp[0],sp[1]]], seg:5, segs:[[sp[0],sp[1]]], score:0, name, color, respawn:0 };
  }
  arenaSegments(p){
    const pts=[[p.x,p.y]]; let acc=0;
    for(let i=1;i<p.trail.length && pts.length<p.seg;i++){
      const dx=p.trail[i][0]-p.trail[i-1][0], dy=p.trail[i][1]-p.trail[i-1][1];
      const d=Math.hypot(dx,dy); if(d===0) continue;
      acc+=d;
      if(acc>=8){ pts.push([p.trail[i][0], p.trail[i][1]]); acc=0; }
    }
    while(pts.length<p.seg) pts.push(pts[pts.length-1]);
    return pts;
  }
  arenaAddPlayer(p){
    const a=this.arenaInit();
    if(a.players[p.id]) { a.players[p.id].name=p.name; return; }
    const idx=Object.keys(a.players).length;
    const colors=["#ff6b6b","#4dabf7","#ffd43b","#69db7c","#f783ac","#ffa94d","#63e6be","#e599f7"];
    a.players[p.id]=this.arenaMakeSnake(p.name, colors[idx%colors.length], idx);
  }
  arenaKill(pl){
    const a=this.arena;
    (pl.segs||[]).forEach(s=>{ a.orbs.push([Math.round(s[0]),Math.round(s[1])]); });
    while(a.orbs.length>120) a.orbs.splice(Math.floor(Math.random()*a.orbs.length),1);
    pl.respawn=10; pl.segs=[];
  }
  arenaBroadcast(){
    const a=this.arena; if(!a) return;
    const msg=JSON.stringify({type:"arena",
      players:Object.values(a.players).map(p=>({name:p.name, segs:(p.segs||[]).map(s=>[Math.round(s[0]),Math.round(s[1])]), score:p.score, color:p.color, respawn:p.respawn>0})),
      orbs:a.orbs, timeLeft:Math.ceil(a.ticksLeft/10), phase:a.phase, winnerMsg:a.winnerMsg,
      wins:Object.entries(a.wins).map(([id,n])=>({name:(this.data.players.find(p=>p.id===Number(id))||{}).name||"?", wins:n})).sort((x,y)=>y.wins-x.wins)
    });
    for(const ws of this.state.getWebSockets()){
      const pid=Number(this.state.getTags(ws)[0]);
      if(a.players[pid]){ try{ ws.send(msg); }catch(e){} } // チャット用ソケット（生存者）には送らない
    }
  }
  async alarm(){
    const a=this.arena;
    if(!a || Object.keys(a.players).length===0){ this.arena=null; return; }
    a.tick++;
    if(a.phase==="playing"){
      a.ticksLeft--;
      const ps=Object.values(a.players);
      for(const p of ps){
        if(p.respawn>0){ p.respawn--; if(p.respawn===0){ const idx=Object.keys(a.players).findIndex(k=>a.players[k]===p); const s=this.arenaMakeSnake(p.name, p.color, idx); p.x=s.x; p.y=s.y; p.angle=s.angle; p.targetAngle=s.targetAngle; p.trail=s.trail; p.seg=5; p.segs=s.segs; } continue; }
        let diff=p.targetAngle-p.angle;
        while(diff>Math.PI) diff-=2*Math.PI; while(diff<-Math.PI) diff+=2*Math.PI;
        const maxTurn=3.4*0.1;
        p.angle += Math.max(-maxTurn, Math.min(maxTurn, diff));
        p.x += Math.cos(p.angle)*6.2; p.y += Math.sin(p.angle)*6.2;
        if(p.x<4||p.x>=a.W-4||p.y<4||p.y>=a.H-4){ this.arenaKill(p); continue; }
        const last=p.trail[0];
        if(Math.hypot(p.x-last[0], p.y-last[1])>=3){ p.trail.unshift([p.x,p.y]); if(p.trail.length>140) p.trail.length=140; }
        else p.trail[0]=[p.x,p.y];
        const oi=a.orbs.findIndex(o=>Math.hypot(o[0]-p.x,o[1]-p.y)<13);
        if(oi>=0){ a.orbs.splice(oi,1); p.score++; if(p.seg<80) p.seg++; this.arenaSpawnOrb(); }
      }
      for(const p of ps) if(p.respawn<=0) p.segs=this.arenaSegments(p);
      const dead=new Set();
      for(const p of ps){
        if(p.respawn>0) continue;
        for(const q of ps){
          if(p===q || q.respawn>0) continue;
          if((q.segs||[]).some(s=>Math.hypot(s[0]-p.x, s[1]-p.y)<9)){ dead.add(p); break; }
        }
        if(!dead.has(p)){
          const segs=p.segs||[];
          for(let i=5;i<segs.length;i++){ if(Math.hypot(segs[i][0]-p.x, segs[i][1]-p.y)<9){ dead.add(p); break; } }
        }
      }
      for(let i=0;i<ps.length;i++) for(let j=i+1;j<ps.length;j++){
        const A=ps[i], Bp=ps[j];
        if(A.respawn<=0 && Bp.respawn<=0 && Math.hypot(A.x-Bp.x, A.y-Bp.y)<9){ dead.add(A); dead.add(Bp); }
      }
      dead.forEach(p=>this.arenaKill(p));
      if(a.ticksLeft<=0){
        const ranked=Object.entries(a.players).sort((x,y)=>y[1].score-x[1].score);
        a.phase="ended"; a.endTicks=50;
        if(ranked.length && ranked[0][1].score>0){
          const wid=Number(ranked[0][0]);
          a.wins[wid]=(a.wins[wid]||0)+1;
          a.winnerMsg="🏆 "+ranked[0][1].name+" の勝ち！（"+ranked[0][1].score+"点）";
          this.data.afterWins=a.wins; await this.save();
        } else a.winnerMsg="勝者なし（全員0点）";
      }
    } else {
      a.endTicks--;
      if(a.endTicks<=0){
        let i=0;
        for(const id of Object.keys(a.players)){ const p=a.players[id]; const s=this.arenaMakeSnake(p.name, p.color, i++); p.x=s.x; p.y=s.y; p.angle=s.angle; p.targetAngle=s.targetAngle; p.trail=s.trail; p.seg=5; p.segs=s.segs; p.score=0; p.respawn=0; }
        a.ticksLeft=900; a.phase="playing"; a.winnerMsg="";
      }
    }
    this.arenaBroadcast();
    await this.state.storage.setAlarm(Date.now()+100);
  }
  async webSocketMessage(ws, message){
    try{
      const m=JSON.parse(String(message));
      const pid=Number(this.state.getTags(ws)[0]);
      const a=this.arena; if(!a || !a.players[pid]) return;
      if(m.type==="dir" && typeof m.angle==="number"){
        a.players[pid].targetAngle=m.angle;
      }
    }catch(e){}
  }
  async webSocketClose(ws){
    const pid=Number(this.state.getTags(ws)[0]);
    if(this.arena && this.arena.players[pid]) delete this.arena.players[pid];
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
    v.chat = me ? (d.chat||[]).filter(m=>this.canSeeChat(me,m)).slice(-200) : [];
    v.chatChannels = me ? this.chatChannels(me) : [];
    v.chatEpoch = d.chatEpoch||0;
    if(me && me.id===d.hostId) v.reports=(d.reports||[]).slice(-50);
    v.roleCfg = d.roleCfg || defaultRoles(d.players.length);
    v.knightStreak = !!d.knightStreak;
    if(me && d.phase!=="lobby"){
      v.myRole=me.role; v.myRoleName=ROLE_DEFS[me.role].name;
      if(me.role==="wolf"||me.role==="ookami") v.wolfMates=d.players.filter(p=>(p.role==="wolf"||p.role==="ookami")&&p.id!==me.id).map(p=>p.name);
      if(me.role==="fanatic") v.wolfMates=d.players.filter(p=>p.role==="wolf"||p.role==="ookami").map(p=>p.name);
      if(me.role==="haitoku"){ const fx=d.players.find(p=>p.role==="fox"); v.foxName=fx?fx.name:null; }
      if(me.role==="twins"){ v.twinMates=d.players.filter(p=>p.role==="twins"&&p.id!==me.id).map(p=>p.name); }
      if(me.role==="lover"){ const lv=d.players.find(p=>p.role==="lover"&&p.id!==me.id); v.loverName=lv?lv.name:null; }
      if(me.role==="god"){ v.allRoles=d.players.map(p=>({name:p.name, role:ROLE_DEFS[p.role].name, alive:p.alive})); }
      if(d.seerResults && d.seerResults[me.id]) v.seerResult=d.seerResults[me.id];
      if(d.seerHistory && d.seerHistory[me.id]) v.seerHistory=d.seerHistory[me.id];
      if(d.sageHistory && d.sageHistory[me.id]) v.sageHistory=d.sageHistory[me.id];
      if(d.mediumResult && d.mediumResult.forId===me.id && me.role==="medium") v.mediumResult=d.mediumResult;
      if(d.mediumHistory && d.mediumHistory[me.id] && me.role==="medium") v.mediumHistory=d.mediumHistory[me.id];
    }
    if(d.phase==="end"){ v.allRoles=d.players.map(p=>({name:p.name, role:ROLE_DEFS[p.role].name, alive:p.alive})); }
    // 誰待ちか（夜は役職名だけ、投票は名前。役職の漏洩にならない範囲で表示）
    v.waitingFor=[];
    if(d.phase==="night" && d.nightEndsAt){ v.nightLeft=Math.max(0, Math.ceil((d.nightEndsAt-Date.now())/1000)); v.nightEndsAt=d.nightEndsAt; }
    if(d.phase==="voting" && d.voteEndsAt){ v.voteLeft=Math.max(0, Math.ceil((d.voteEndsAt-Date.now())/1000)); v.voteEndsAt=d.voteEndsAt; }
    if(d.phase==="hunterShot" && d.shotEndsAt){ v.shotLeft=Math.max(0, Math.ceil((d.shotEndsAt-Date.now())/1000)); v.shotEndsAt=d.shotEndsAt; }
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
        if(me.role==="wolf"||me.role==="ookami"){
          if(d.day===1){ v.acted=true; v.waitInfo="初日は襲撃できません（初日襲いなしルール）"; }
          else if(n.kill===null) v.action={type:"wolf", title:"🐺 襲撃する人を選んでください", targets:this.nonWolves().map(p=>({id:p.id,name:p.name}))};
          else { v.acted=true; v.waitInfo="今晩の襲撃先は "+d.players[n.kill].name+" です"; }
        } else if(me.role==="seer"){
          if(d.day===1){ v.acted=true; v.waitInfo="初日の占いはランダム白で、結果は自動で表示されています"; }
          else if(!n.seerActed) v.action={type:"seer", title:"🔮 占う人を選んでください", targets:this.alive().filter(p=>p.id!==me.id).map(p=>({id:p.id,name:p.name}))};
          else v.acted=true;
        } else if(me.role==="sage"){
          if(d.day===1){ v.acted=true; v.waitInfo="初日の占いはランダム白で、結果は自動で表示されています"; }
          else if(!n.sageActed) v.action={type:"sage", title:"🧙 占う人を選んでください（役職まで分かります）", targets:this.alive().filter(p=>p.id!==me.id).map(p=>({id:p.id,name:p.name}))};
          else v.acted=true;
        } else if(me.role==="knight"){
          if(d.day===1){ v.acted=true; v.waitInfo="初日は護衛できません（初日守りなしルール）"; }
          else if(!n.knightActed) v.action={type:"knight", title:"🛡️ 護衛する人を選んでください", targets:this.alive().filter(p=>p.id!==me.id && (d.knightStreak || p.id!==d.lastGuard)).map(p=>({id:p.id,name:p.name}))};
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
    if(me && me.id===d.hostId && ["morning","discussion","voteResult"].includes(d.phase)) v.canAdvance=true;
    // progress hints
    if(d.phase==="night") v.waiting="夜の行動が終わるのを待っています…";
    if(d.phase==="voting") v.waiting="全員の投票を待っています（"+Object.keys(d.votes).length+"/"+this.alive().length+"）";
    return v;
  }
  async fetch(request){
    const url=new URL(request.url);
    const path=url.pathname.replace(/^\/api/,"");
    const body = request.method==="POST" ? await request.json().catch(()=>({})) : {};
    if(url.pathname==="/ws"){
      await this.load();
      if(!this.data) return json({error:"部屋が見つかりません"},404);
      const me=this.auth({pid:Number(url.searchParams.get("pid")), token:url.searchParams.get("token")});
      if(!me) return new Response("auth error",{status:401});
      const pair=new WebSocketPair();
      this.state.acceptWebSocket(pair[1], [String(me.id)]);
      // 霊界アリーナは死者だけ参加（生存者はチャット受信用ソケットのみ）
      if(!me.alive && this.data.phase!=="lobby" && this.data.phase!=="end"){
        this.arenaAddPlayer(me);
        const cur=await this.state.storage.getAlarm();
        if(cur===null) await this.state.storage.setAlarm(Date.now()+150);
      }
      return new Response(null,{status:101, webSocket:pair[0]});
    }
    if(path==="/create"){
      const name=String(body.name||"").replace(/[<>&"'`]/g,"").trim().slice(0,12);
      if(!name) return json({error:"名前を入れてください"},400);
      if(!nameAllowed(name)) return json({error:"その名前は使えません。別の名前を入れてください"},400);
      const pid=0;
      this.data={ room:url.searchParams.get("room")||"", hostId:pid, phase:"lobby", day:0,
        players:[{id:pid,name,token:token(),role:null,alive:true,lastSeen:Date.now()}],
        night:null, nightEndsAt:null, votes:{}, voteEndsAt:null, shotEndsAt:null, publicLog:["部屋が作られました"], seerResults:{}, seerHistory:{}, sageResults:{}, sageHistory:{}, mediumResult:null, mediumHistory:{}, roleCfg:null, knightStreak:false,
        lastGuard:null, lastExecuted:null, morningMsg:"", voteMsg:"", voteDetail:"", winner:null, endReason:"", isPublic: body.public!==false, lastReg:0, afterWins:{}, chat:[], chatSeq:0, chatEpoch:0, reports:[], reportSeq:0 };
      await this.save();
      await this.syncRegistry();
      return json({room:this.data.room, pid, token:this.data.players[0].token});
    }
    await this.load();
    if(!this.data) return json({error:"部屋が見つかりません"},404);
    if(path==="/join"){
      if(this.data.phase!=="lobby") return json({error:"ゲームは既に始まっています"},400);
      const name=String(body.name||"").replace(/[<>&"'`]/g,"").trim().slice(0,12);
      if(!name) return json({error:"名前を入れてください"},400);
      if(!nameAllowed(name)) return json({error:"その名前は使えません。別の名前を入れてください"},400);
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
      // ブラウザを閉じる等で応答が途絶えた人を待たずに進める（60秒応答なし＝退出扱い）
      const dd=this.data;
      if(dd.phase==="night" && dd.day>1 && dd.nightEndsAt && Date.now()>=dd.nightEndsAt){ await this.resolveNight(); dirty=true; }
      if(dd.phase==="voting"){
        let changed=false;
        this.alive().forEach(p=>{ if(dd.votes[p.id]===undefined && this.gone(p)){ dd.votes[p.id]=-1; (dd.noVote=dd.noVote||[]).push(p.id); changed=true; } });
        const voteExpired = dd.voteEndsAt && Date.now()>=dd.voteEndsAt;
        if(Object.keys(dd.votes).length>=this.alive().length && Object.keys(dd.votes).length>0){ this.resolveVote(); changed=true; }
        else if(voteExpired){ this.resolveVote(); changed=true; }
        if(changed) dirty=true;
      }
      if(dd.phase==="hunterShot"){ const hp=dd.players[dd.pendingHunter]; if(hp && (this.gone(hp) || (dd.shotEndsAt && Date.now()>=dd.shotEndsAt))){ await this.finishHunterShot(hp,-1); dirty=true; } }
      if(dd.phase==="lobby"){
        const before=dd.players.length;
        dd.players=dd.players.filter(p=>p.id===dd.hostId || Date.now()-(p.lastSeen||0)<=1800000);
        if(dd.players.length!==before){ dd.publicLog.push("応答のない参加者をロビーから外しました"); dirty=true; await this.syncRegistry(); }
      }
      if(dirty) await this.save();
      return json(this.view(me));
    }
    // everything below needs auth in body
    const me=this.auth(body);
    if(!me) return json({error:"認証エラー"},401);
    me.lastSeen=Date.now();
    if(path==="/chat"){
      const ch=String(body.ch||"village");
      const rawText=String(body.text||"").replace(/[\u0000-\u001f\u007f]/g," ").trim().slice(0,200);
      if(!rawText) return json({error:"メッセージを入れてください"},400);
      if(hasPersonalInfo(rawText)) return json({error:"電話番号・メールアドレス・URLは送信できません"},400);
      const censoredResult=censorText(rawText);
      const text=censoredResult.text;
      const chk=this.chatSendCheck(me,ch);
      if(!chk.ok) return json({error:chk.reason},403);
      const now=Date.now();
      if(now-(me.lastChatAt||0)<700) return json({error:"少し間隔をあけて送ってください"},429);
      me.lastChatAt=now;
      const d=this.data;
      d.chat=d.chat||[]; d.chatSeq=(d.chatSeq||0)+1;
      const m={id:d.chatSeq, epoch:d.chatEpoch||0, ch, pid:me.id, name:me.name, text, ts:now, day:d.day, phase:d.phase};
      d.chat.push(m);
      if(d.chat.length>400) d.chat=d.chat.slice(-400);
      await this.save();
      this.broadcastChat(m);
      const v=this.view(me); if(censoredResult.censored) v.chatCensored=true;
      return json(v);
    }
    if(path==="/chat-pin" || path==="/chat-delete" || path==="/chat-report"){
      const d=this.data;
      const m=(d.chat||[]).find(x=>x.id===Number(body.msgId) && (x.epoch||0)===(d.chatEpoch||0));
      if(!m) return json({error:"メッセージが見つかりません"},404);
      if(!this.canSeeChat(me,m)) return json({error:"そのメッセージは見られません"},403);
      if(path==="/chat-report"){
        if(m.pid===me.id) return json({error:"自分のメッセージは通報できません"},400);
        d.reports=d.reports||[];
        if(d.reports.some(r=>r.msgId===m.id && r.reporterId===me.id)) return json({error:"通報済みです"},400);
        const reason=censorText(String(body.reason||"").replace(/[\u0000-\u001f\u007f]/g," ").trim().slice(0,100)).text;
        d.reportSeq=(d.reportSeq||0)+1;
        d.reports.push({id:d.reportSeq, msgId:m.id, ch:m.ch, pid:m.pid, name:m.name, text:m.text,
          reporterId:me.id, reporterName:me.name, reason, ts:Date.now()});
        if(d.reports.length>100) d.reports=d.reports.slice(-100);
        await this.save();
        return json({ok:true, message:"ホストに通報しました"});
      }
      // ピン留め・削除はホストのみ（荒らし対応。ホストでも見えないチャンネルは操作不可）
      if(me.id!==d.hostId) return json({error:"ホストだけができます"},403);
      if(path==="/chat-pin"){
        if(!m.pinned && d.chat.filter(x=>x.ch===m.ch && x.pinned).length>=5)
          return json({error:"ピン留めはチャンネルごとに5件までです"},400);
        m.pinned=!m.pinned;
        await this.save();
        this.broadcastChatEvent(m,{type:"chatPin", id:m.id, epoch:m.epoch||0, ch:m.ch, pinned:!!m.pinned});
        return json(this.view(me));
      }
      // chat-delete
      d.chat=d.chat.filter(x=>x!==m);
      d.reports=(d.reports||[]).filter(r=>r.msgId!==m.id);
      await this.save();
      this.broadcastChatEvent(m,{type:"chatDelete", id:m.id, epoch:m.epoch||0, ch:m.ch});
      return json(this.view(me));
    }
    if(path==="/config"){
      if(me.id!==this.data.hostId) return json({error:"ホストだけが設定を変更できます"},403);
      if(this.data.phase!=="lobby") return json({error:"開始後は変更できません"},400);
      if(body.cfg){
        const cfg={};
        ROLE_KEYS.forEach(k=>{ const v=Math.max(0,Math.min(30,parseInt(body.cfg[k],10)||0)); cfg[k]=v; });
        this.data.roleCfg=cfg;
      }
      if(typeof body.knightStreak==="boolean") this.data.knightStreak=body.knightStreak;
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
      if(!cfg.wolf && !cfg.ookami) return json({error:"人狼が0人です"},400);
      if(cfg.twins===1) return json({error:"共有者は2人以上必要です"},400);
      if(cfg.lover===1 || cfg.lover>2) return json({error:"恋人はちょうど2人必要です"},400);
      const deck=[]; Object.keys(cfg).forEach(k=>{ for(let i=0;i<cfg[k];i++) deck.push(k); });
      shuffle(deck);
      this.data.players.forEach((p,i)=>{ p.role=deck[i]; p.alive=true; });
      this.data.chat=(this.data.chat||[]).filter(m=>m.ch==="village");
      this.data.day=1; this.data.phase="night";
      this.data.night={kill:null, guard:null, seerActed:false, sageActed:false, knightActed:false, nekoActed:false, revive:null, curseFox:null, firstWhite:null};
      this.data.night.firstWhite=this.pickFirstWhite();
      // 初日占いはランダム白を自動表示：開始時点で占い師へ結果を渡し、初日の夜はそのまま朝へ進める（ボタン操作なし）
      {
        const seer=this.data.players.find(p=>p.role==="seer");
        const fw=this.data.players[this.data.night.firstWhite];
        if(seer && fw){
          this.data.night.seerActed=true;
          this.recordSeer(seer.id, {targetName:fw.name, isWolf:false, day:1});
          if(fw.role==="fox") this.data.night.curseFox=fw.id;
        }
        const sage=this.data.players.find(p=>p.role==="sage");
        if(sage){
          const cand=this.data.players.filter(p=>p.id!==sage.id && p.role!=="wolf");
          if(cand.length){
            const tw=cand[Math.floor(Math.random()*cand.length)];
            this.data.night.sageActed=true;
            this.recordSage(sage.id, {targetName:tw.name, isWolf:false, roleName:null, day:1});
            if(tw.role==="fox" && this.data.night.curseFox===null) this.data.night.curseFox=tw.id;
          }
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
        this.recordSeer(me.id, {targetName:fw.name, isWolf:false, day:1});
        if(fw.role==="fox") d.night.curseFox=fw.id;
        if(this.nightComplete()) await this.resolveNight();
        await this.save();
        return json(this.view(me));
      }
      if(me.role==="knight" && target===-1){
        if(d.night.knightActed) return json({error:"行動済みです"},400);
        d.night.knightActed=true; d.night.guard=null; // 護衛しない
        await this.save();
        return json(this.view(me));
      }
      if(me.role==="nekomata" && target===-1){
        if(d.night.nekoActed) return json({error:"行動済みです"},400);
        d.night.nekoActed=true; // 蘇生しない（能力は温存）
        await this.save();
        return json(this.view(me));
      }
      if(!tp || tp.id===me.id) return json({error:"対象が不正です"},400);
      if(me.role!=="nekomata" && !tp.alive) return json({error:"対象が不正です"},400);
      if(me.role==="wolf"||me.role==="ookami"){
        if(d.day===1) return json({error:"初日は襲撃できません"},400);
        if(d.night.kill!==null) return json({error:"襲撃先は決定済みです"},400);
        if(tp.role==="wolf"||tp.role==="ookami") return json({error:"人狼は襲撃できません"},400);
        d.night.kill=target;
      } else if(me.role==="seer"){
        if(d.night.seerActed) return json({error:"占い済みです"},400);
        d.night.seerActed=true;
        this.recordSeer(me.id, {targetName:tp.name, isWolf:tp.role==="wolf", day:d.day});
        if(tp.role==="fox") d.night.curseFox=tp.id; // 妖狐は占われると呪殺される（占い師には「人狼ではない」と出る）
      } else if(me.role==="sage"){
        if(d.night.sageActed) return json({error:"占い済みです"},400);
        d.night.sageActed=true;
        this.recordSage(me.id, {targetName:tp.name, isWolf:tp.role==="wolf", role:tp.role, roleName:ROLE_DEFS[tp.role].name, day:d.day});
        if(tp.role==="fox") d.night.curseFox=tp.id; // 賢者が妖狐を見ると呪殺される
      } else if(me.role==="nekomata"){
        if(me.nekoUsed || d.night.nekoActed) return json({error:"蘇生は使えません"},400);
        if(tp.alive) return json({error:"死んだ人だけ蘇生できます"},400);
        d.night.nekoActed=true; d.night.revive=target; me.nekoUsed=true;
      } else if(me.role==="knight"){
        if(d.day===1) return json({error:"初日は護衛できません"},400);
        if(d.night.knightActed) return json({error:"護衛済みです"},400);
        if(!d.knightStreak && d.lastGuard===target) return json({error:"同じ人を2晩連続では護衛できません"},400);
        d.night.knightActed=true; d.night.guard=target;
      } else return json({error:"あなたの役職に夜の行動はありません"},400);
      await this.save();
      return json(this.view(me));
    }
    if(path==="/vote"){
      const d=this.data;
      if(d.phase!=="voting" || !me.alive) return json({error:"今は投票できません"},400);
      if(d.votes[me.id]!==undefined) return json({error:"投票済みです"},400);
      const target=Number(body.target);
      if(target!==-1){
        const tp=d.players[target];
        if(!tp || !tp.alive || tp.id===me.id) return json({error:"対象が不正です"},400);
      }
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
      this.recordMedium({targetName:tp.name, isWolf:tp.role==="wolf", day:d.day});
      d.phase="voteResult";
      if(tp.role==="hunter"){ if(this.maybeHunter([tp],["dictate"],"voteResult")){ await this.save(); return json(this.view(me)); } }
      this.checkWin();
      await this.save();
      return json(this.view(me));
    }
    if(path==="/rematch"){
      const d=this.data;
      if(me.id!==d.hostId) return json({error:"ホストだけが始められます"},403);
      if(d.phase!=="end") return json({error:"ゲーム終了後だけ使えます"},400);
      d.matchNo=(d.matchNo||1)+1;
      d.phase="lobby"; d.day=0; d.night=null; d.nightEndsAt=null; d.votes={}; d.voteEndsAt=null; d.shotEndsAt=null;
      d.lastGuard=null; d.lastExecuted=null; d.morningMsg=""; d.voteMsg=""; d.voteDetail="";
      d.winner=null; d.endReason=""; d.pendingHunter=null; d.seerResults={}; d.seerHistory={}; d.sageResults={}; d.sageHistory={}; d.mediumResult=null; d.mediumHistory={}; d.noVote=[];
      d.chat=[]; d.chatEpoch=(d.chatEpoch||0)+1; d.reports=[];
      d.publicLog=["第"+d.matchNo+"試合目のロビーです。同じメンバーと設定で続けられます。ホストが開始してください"];
      d.players.forEach(p=>{ p.alive=true; p.left=false; p.role=null; p.nekoUsed=false; p.dictUsed=false; p.lastSeen=Date.now(); });
      await this.save();
      await this.syncRegistry();
      return json(this.view(me));
    }
    if(path==="/advance"){
      const d=this.data;
      if(me.id!==d.hostId) return json({error:"ホストだけが進められます"},403);
      if(d.phase==="morning"){ d.phase="discussion"; }
      else if(d.phase==="discussion"){ d.phase="voting"; d.votes={}; d.voteEndsAt=Date.now()+60000; }
      else if(d.phase==="voteResult"){
        d.day++; d.phase="night"; d.night={kill:null, guard:null, seerActed:false, sageActed:false, knightActed:false, nekoActed:false, revive:null, curseFox:null}; d.voteMsg=""; d.voteDetail="";
        d.nightEndsAt=Date.now()+30000; // 夜はタイマー制（30秒固定。全員の行動が終わっても時間まで進まない＝タイミング漏洩防止）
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
        d.publicLog.push(me.name+" さんが退出しました");
        if(me.id===d.hostId){
          const cand=d.players.filter(p=>p.id!==me.id && !p.left).sort((a,b)=>((b.alive?1:0)-(a.alive?1:0)) || ((b.lastSeen||0)-(a.lastSeen||0)))[0];
          if(cand){ d.hostId=cand.id; d.publicLog.push(cand.name+" さんがホストになりました"); }
        }
        if(d.phase==="hunterShot" && d.pendingHunter===me.id) await this.finishHunterShot(me, -1);
        if(d.phase==="voting" && Object.keys(d.votes).length>=this.alive().filter(p=>!this.gone(p)).length && Object.keys(d.votes).length>0) this.resolveVote();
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
    if(url.pathname==="/ws"){
      const room=(url.searchParams.get("room")||"").toUpperCase();
      if(!room) return json({error:"部屋コードが必要です"},400);
      const stub=env.ROOMS.get(env.ROOMS.idFromName(room));
      return stub.fetch(request);
    }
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
