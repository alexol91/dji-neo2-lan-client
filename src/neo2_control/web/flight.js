const $ = id => document.getElementById(id);
const token = document.querySelector('meta[name="neo2-token"]').content;
const configuredPrefix = document.querySelector('meta[name="neo2-api-prefix"]')?.content;
const apiPrefix = typeof configuredPrefix==='string'&&/^\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+$/.test(configuredPrefix)?configuredPrefix:'/api/flight';
const authorization = document.querySelector('meta[name="neo2-auth"]')?.content==='bearer'
  ? {Authorization:'Bearer '+token} : {'X-Neo2-Token':token};
const remoteTargets = document.querySelector('meta[name="neo2-command-mode"]')?.content==='remote-target';
let nextWindow=null;
const roundTrips=[];
const remoteRoundTrip=()=>roundTrips.length?Math.max(...roundTrips):null;
const evidenceLimit=()=>remoteTargets?Math.min(2,.5+(remoteRoundTrip()||0)):.5;
let current = {}, lease = null, sequence = 0, held = false, renewing = false;
let refreshing = false, frameBusy = false, frameUrl = null, challenge = null, confirmationTimer;
let frameAt = -Infinity, frameGeneration = null;
let frameAgeSeconds = Infinity, frameId = null, statusAt = -Infinity;
let landingConfirmationBusy = false;
let recoveringOwner = false, operatorContext = 0;
let mutation = null;
let loadedProgram=null,programError='',programStarting=false,activeProgramId=null,programFileSerial=0;
const keys = new Set();
// Trial profiles grade each motion key: a key held for 250 ms is full speed;
// otherwise each tap within the last second adds 5 % (1 Hz = 5 %, 20 Hz = 100 %).
const taps = new Map(), pressedAt = new Map(), TAP_WINDOW_MS = 1000, FULL_HOLD_MS = 250, TAP_LEVEL = .05;
function clearKeys(){keys.clear();taps.clear();pressedAt.clear();}
function keyLevel(code,now){
  const down=pressedAt.get(code);
  if(keys.has(code)&&down!==undefined&&now-down>=FULL_HOLD_MS)return 1;
  const recent=(taps.get(code)||[]).filter(at=>now-at<TAP_WINDOW_MS);taps.set(code,recent);
  return Math.min(1,recent.length*TAP_LEVEL);
}
// The level is a share of the axis' maximum speed. DJI Fly sends
// 1000*sqrt(stick travel), so speed grows with the square of the channel:
// a speed share p needs maximum*sqrt(p). Small shares may sit in the
// aircraft's dead band and not move it.
function gradedAxis(positive,negative,maximum){
  const now=performance.now();
  const graded=level=>level>0&&maximum>0?Math.round(maximum*Math.sqrt(level)):0;
  return graded(keyLevel(positive,now))-graded(keyLevel(negative,now));
}
const airborne = () => ['taking_off', 'flying'].includes(current.state);
const recoveryPeerMatches = () => current.recovery?.required!==true || current.recovery.peer_match===true;
// The aircraft's own fresh telemetry reporting motors off and not flying is
// the operator's standing ground attestation, also for an unresolved flight.
const observedGrounded = () => {const t=current.telemetry||{};return current.connected===true&&t.motors_on===false&&t.flying===false&&statusAge(t.component_age_seconds?.motion)<=.5;};
const canRequestLand = () => !observedGrounded() && !recoveringOwner && current.controller_owner?.available!==false && recoveryPeerMatches() && (airborne() || (!!current.possible_airborne && current.connected===true && ['landing','fault'].includes(current.state)));
const confirmationFresh = () => ['flag','motion','control','ready'].every(name=>statusAge(current.landing_confirmation?.component_age_seconds?.[name])<=evidenceLimit())&&statusAge(current.landing_confirmation?.component_age_seconds?.route)<2;
const canConfirmLanding = () => !recoveringOwner && current.controller_owner?.available!==false && recoveryPeerMatches() && confirmationFresh() && current.landing_confirmation?.available===true && current.landing_confirmation?.needed===true && current.connected===true && current.possible_airborne===true && ['landing','fault'].includes(current.state);
const focused = () => document.visibilityState === 'visible' && document.hasFocus();
const liveImage = () => !!current.connection?.video?.live && statusAge(current.connection?.video?.last_encoded_age_seconds)<=2 && statusAge(current.connection?.video?.preview_age_seconds)<=3 && frameGeneration===current.connection?.generation && frameAgeSeconds+(performance.now()-frameAt)/1000<3;
const states = {disconnected:'Au repos', not_ready:'Préparation', ready:'Prêt', armed:'Essai autorisé', taking_off:'Décollage', flying:'En vol', landing:'Atterrissage', fault:'Vérification nécessaire'};
// Why the controller stopped or refuses flight, in the operator's words.
const safetyReasons = {
  telemetry_stale:'télémétrie du drone reçue en retard (plus de 0,5 s). Cause fréquente : PC surchargé.',
  link_unavailable:'liaison radio avec le drone perdue.',
  wifi_control_stale:'canal de contrôle Wi-Fi muet depuis plus de 0,5 s.',
  wifi_control_unconfirmed:'canal de contrôle Wi-Fi non confirmé par le drone.',
  battery_stale:'niveau de batterie non reçu à temps.',
  battery_unavailable_or_low:'batterie sous 20 % ou inconnue.',
  altitude_invalid_or_limit:'altitude hors de la limite de l’essai ou inconnue.',
  distance_invalid_or_limit:'distance au point initial hors limite ou inconnue.',
  position_invalid:'position GPS non valide.',
  yaw_unavailable_or_invalid:'cap du drone indisponible.',
  flight_state_unknown:'état en vol / au sol du drone inconnu.',
  flight_state_inconsistent:'état du drone incohérent (vol sans moteurs ou sol avec moteurs).',
  landing_unconfirmed:'atterrissage demandé mais pas encore constaté ; près du sol, le drone attend souvent une confirmation.',
  landing_ack_timeout:'le drone n’a pas acquitté l’atterrissage à temps.',
  unresolved_previous_flight:'un vol précédent n’a pas été clos.',
  unexpected_aircraft_activity:'moteurs ou vol détectés sans commande de cette page.',
  telemetry_source_mismatch:'source de télémétrie inattendue.',
};
function renderSafety(s){
  const reason=s.fault_reason,banner=$('safety-banner');
  banner.hidden=!reason;if(!reason)return;
  banner.textContent=`Arrêt de sécurité : ${safetyReasons[reason]||reason}`;
}
const reasons = {ground_state_unconfirmed:'Confirme visuellement que le drone est posé, moteurs arrêtés.', ground_confirmation_unavailable:'Attends les données du drone avant de confirmer le sol.', camera_not_ready:'La caméra se prépare.', command_pending:'Une commande caméra est déjà en cours.', invalid_state:'L’état du drone a changé. Vérifie la page.', operator_lease_invalid:'L’autorisation a expiré. Prépare un nouvel essai.', confirmation_invalid_or_expired:'La confirmation a expiré.', drone_or_wifi_interface_already_owned:'Une autre page utilise le drone. Déconnecte-la avant de continuer.', controller_owner_unavailable:'Le contrôleur ne répond plus.', camera_busy:'Arrête l’enregistrement avant une nouvelle capture.'};
function message(text, error=false) { $('message').textContent=text; $('message').classList.toggle('error',error); }
function obsoleteMutation(){const error=new Error('La connexion a changé. Vérifie l’état du drone avant une nouvelle demande.');error.name='ObsoleteMutation';return error;}
function statusAge(value){const elapsed=(performance.now()-statusAt)/1000;return Number.isFinite(value)&&value>=0&&Number.isFinite(elapsed)&&elapsed>=0?value+elapsed:Infinity;}
function conservativeStatus(data,roundTrip){
  const age=value=>Number.isFinite(value)&&value>=0?value+roundTrip:null;
  const t=data.telemetry,c=data.connection,proof=data.landing_confirmation;
  const video=c?.video?{...c.video,last_encoded_age_seconds:age(c.video.last_encoded_age_seconds),preview_age_seconds:age(c.video.preview_age_seconds)}:undefined;
  const confirmationAges={};
  for(const [name,field] of [['flag','received_at'],['motion','motion_received_at'],['control','control_received_at'],['route','route_seen_at'],['ready','ready_at']]){
    const stamp=proof?.[field];confirmationAges[name]=Number.isFinite(data.now)&&Number.isFinite(stamp)?age(data.now-stamp):null;
  }
  return {...data,_client_received_at:performance.now(),
    ...(t?{telemetry:{...t,age_seconds:age(t.age_seconds),component_age_seconds:Object.fromEntries(Object.entries(t.component_age_seconds||{}).map(([key,value])=>[key,age(value)]))}}:{}),
    ...(c?{connection:{...c,...(video?{video}:{})}}:{}),
    ...(proof?{landing_confirmation:{...proof,component_age_seconds:confirmationAges}}:{})};
}
async function jsonRequest(path,body,context,signal){
  const start=performance.now();
  const r=await fetch(apiPrefix+'/'+path,{method:body===undefined?'GET':'POST',headers:{...authorization,...(body===undefined?{}:{'Content-Type':'application/json'})},...(body===undefined?{}:{body:JSON.stringify(body)}),cache:'no-store',signal:signal||AbortSignal.timeout(1500)});
  if(r.status===401)throw new Error('Recharge la page pour reprendre la session.');
  const data=await r.json();
  if(context!==operatorContext)throw obsoleteMutation();
  if(!r.ok)throw new Error(reasons[data.error]||'La demande n’a pas abouti. Vérifie l’état du drone et renouvelle la préparation si nécessaire.');
  const elapsed=(performance.now()-start)/1000;
  if(!Number.isFinite(elapsed)||elapsed<0)throw new Error('La durée de la demande est invalide.');
  if(remoteTargets){roundTrips.push(elapsed);if(roundTrips.length>8)roundTrips.shift();}
  const result=path==='status'?conservativeStatus(data,elapsed):data.status?{...data,status:conservativeStatus(data.status,elapsed)}:data;
  return remoteTargets&&body!==undefined?{...result,_request_started_at:start}:result;
}
async function api(path,body,{background=false}={}){
  const context=operatorContext;
  if(body===undefined)return jsonRequest(path,body,context);
  const expectedOwnerEpoch=current.controller_owner?.epoch,expectedConnectionGeneration=current.connection?.generation;
  if(typeof expectedOwnerEpoch!=='string'||!/^[0-9a-f]{48}$/.test(expectedOwnerEpoch)||(expectedConnectionGeneration!==null&&(typeof expectedConnectionGeneration!=='string'||!/^[0-9a-f]{24}$/.test(expectedConnectionGeneration))))throw new Error('Attends un état valide du contrôleur avant une nouvelle demande.');
  if(mutation){
    const preparation=path==='intent'&&['prepare','takeoff','disarm','program_start'].includes(body.action);
    const preemptBackground=!background&&preparation&&mutation.background&&['control','keepalive'].includes(mutation.action);
    if(preemptBackground||(path==='intent'&&['land','force_land'].includes(body.action)&&(mutation.path==='camera'||['control','keepalive','program_start','program_keepalive'].includes(mutation.action)))){mutation.controller.abort();mutation=null;}
    else throw new Error('Une demande est déjà en cours. Vérifie son résultat avant une nouvelle action.');
  }
  const item={path,action:body.action,context,background,controller:new AbortController()};mutation=item;
  const signal=AbortSignal.any([item.controller.signal,AbortSignal.timeout(1500)]);
  try{
    let issuedAfter=performance.now(),window;
    if(remoteTargets&&nextWindow&&
        (issuedAfter-nextWindow.issuedAfter)/1000+(remoteRoundTrip()||0)+.2<nextWindow.value.expires_in_seconds){
      ({value:window,issuedAfter}=nextWindow);nextWindow=null;
    }else{
      nextWindow=null;window=await jsonRequest('window',undefined,context,signal);
    }
    if(mutation!==item||context!==operatorContext)throw obsoleteMutation();
    if(typeof window.ticket!=='string'||!window.ticket||!Number.isSafeInteger(window.mutation_sequence)||window.mutation_sequence<1||!Number.isFinite(window.expires_in_seconds)||window.expires_in_seconds<=0||window.expires_in_seconds>(remoteTargets?2:.25))throw new Error('La demande ne peut pas être autorisée. Vérifie la connexion.');
    if(window.owner_epoch!==expectedOwnerEpoch||window.connection_generation!==expectedConnectionGeneration){invalidateOperatorContext();throw obsoleteMutation();}
    if(performance.now()-issuedAfter>=window.expires_in_seconds*1000)throw new Error('La demande a expiré avant son envoi. Vérifie la connexion.');
    const result=await jsonRequest(path,{...body,...(remoteTargets?{round_trip_seconds:remoteRoundTrip()}:{}),ingress:{ticket:window.ticket,mutation_sequence:window.mutation_sequence,expected_owner_epoch:expectedOwnerEpoch,expected_connection_generation:expectedConnectionGeneration}},context,signal);
    if(mutation!==item||context!==operatorContext)throw obsoleteMutation();
    if(remoteTargets&&result.next_window)nextWindow={value:result.next_window,issuedAfter:result._request_started_at};
    return result;
  }catch(error){if(mutation!==item||context!==operatorContext)throw obsoleteMutation();throw error;}
  finally{if(mutation===item)mutation=null;}
}
const intent=async(action,parameters={},options)=>{const result=await api('intent',{action,parameters},options);if(remoteTargets&&result.status)render(result.status);return result;};
async function perform(fn) {try {await fn();}catch(e){if(e.name!=='ObsoleteMutation')message(e.message,true);}finally{await refresh();}}
function cancelConfirmation(){challenge=null;clearTimeout(confirmationTimer);$('takeoff-dialog').close();}
function invalidateOperatorContext(){
  nextWindow=null;
  operatorContext++;lease=null;sequence=0;held=false;activeProgramId=null;programStarting=false;clearKeys();cancelConfirmation();
  if(mutation){mutation.controller.abort();mutation=null;}
  $('deadman').textContent='Commande inactive';$('deadman').classList.remove('active');takeoffReadiness();
  if(frameUrl)URL.revokeObjectURL(frameUrl);
  frameUrl=null;frameAt=-Infinity;frameAgeSeconds=Infinity;frameId=null;frameGeneration=null;$('preview').src='';$('preview').hidden=true;$('empty-preview').hidden=false;
}
async function requestOwnerRecovery(){
  if(recoveringOwner||current.controller_owner?.restart_available!==true)return;
  recoveringOwner=true;invalidateOperatorContext();$('recover-owner').disabled=true;
  try{
    const result=await intent('recover_owner');
    if(result.status)render(result.status);
    message('La reprise est prête. Connecte le drone pour vérifier son état et demander l’atterrissage si nécessaire.');
  }catch(e){message(e.message,true);}finally{recoveringOwner=false;await refresh();}
}
async function requestConnectionRetry(){
  if(recoveringOwner||current.controller_owner?.available===false||current.recovery?.connection_retry_available!==true)return;
  recoveringOwner=true;invalidateOperatorContext();$('retry-connection').disabled=true;
  try{
    await intent('reconnect');
    message('Reconnexion demandée pour vérifier le drone. Aucun mouvement ne sera repris.');
  }catch(e){message(e.message,true);}finally{recoveringOwner=false;await refresh();}
}
async function requestForceLand(){if(!canRequestLand())return;lease=null;activeProgramId=null;cancelConfirmation();try{const result=await intent('force_land');message(result.landing_already_pending?'Une demande d’atterrissage attend encore sa réponse.':'Atterrissage forcé demandé. Vérifie le drone.');}catch(e){message(e.message,true);}await refresh();}
async function requestLand(){if(!canRequestLand())return;lease=null;activeProgramId=null;cancelConfirmation();try{const result=await intent('land');message(result.landing_already_pending?'La demande d’atterrissage est déjà en cours. Vérifie le drone.':'Atterrissage demandé. Vérifie le drone.');}catch(e){message(e.message,true);}await refresh();}
async function requestLandingConfirmation(){
  if(landingConfirmationBusy||!canConfirmLanding())return;
  landingConfirmationBusy=true;lease=null;held=false;clearKeys();cancelConfirmation();
  $('deadman').textContent='Commande inactive';$('deadman').classList.remove('active');
  $('confirm-landing').disabled=true;
  const generation=current.connection?.generation;
  try{
    const prepared=await intent('prepare',{operation:'landing'});
    if(generation!==current.connection?.generation||!canConfirmLanding())throw new Error('L’état du drone a changé. Vérifie la demande d’atterrissage.');
    if(typeof prepared.confirmation_token!=='string'||!prepared.confirmation_token)throw new Error('La confirmation a expiré. Vérifie la demande du drone.');
    await intent('confirm_landing',{confirmation_token:prepared.confirmation_token});
    message('Confirmation d’atterrissage demandée. Vérifie le drone.');
  }catch(e){message(e.message,true);}finally{landingConfirmationBusy=false;await refresh();}
}
// One click on the round button starts a visible 5 s countdown; a second
// click cancels it. At zero the page sends the ground statement (the
// aircraft is assumed on the ground), authorisation and takeoff at once,
// inside the 5 s server windows. In flight the page keeps the lease alive
// while it is visible and focused; Escape, Land or leaving the tab lands,
// and the PC owner lands on its own if renewals stop.
const TAKEOFF_COUNTDOWN_MS=5000;let countdownStartedAt=null,launching=false;
function holdEligible(){
  const t=current.telemetry||{};
  // After an unconfirmed landing the aircraft is assumed down when its own
  // telemetry reports motors off and not flying; launch() then reconciles.
  return current.connected===true&&(current.possible_airborne===false||current.state==='fault')
    &&(current.recovery?.required!==true||current.recovery.peer_match===true&&observedGrounded())
    &&['not_ready','ready','fault'].includes(current.state)&&t.motors_on===false&&t.flying===false&&liveImage();
}
function holdProgress(value,label='Décoller'){
  $('hold-takeoff').style?.setProperty('--progress',String(value));
  const text=$('hold-takeoff').querySelector?.('span');if(text)text.textContent=label;
}
function cancelCountdown(reason){if(countdownStartedAt===null)return;countdownStartedAt=null;holdProgress(0);if(reason)message(reason,true);}
function holdTick(){
  if(launching||countdownStartedAt===null)return;
  if(!holdEligible()||!focused()){cancelCountdown('Décollage annulé : drone non prêt, image directe absente ou onglet inactif.');return;}
  const elapsed=performance.now()-countdownStartedAt,progress=Math.min(1,elapsed/TAKEOFF_COUNTDOWN_MS);
  holdProgress(progress,String(Math.max(1,Math.ceil((TAKEOFF_COUNTDOWN_MS-elapsed)/1000))));
  if(progress>=1){countdownStartedAt=null;void launch();}
}
function startCountdown(){
  if(launching)return;
  if(countdownStartedAt!==null){cancelCountdown('Décollage annulé.');return;}
  if(!holdEligible()){message('Décollage impossible : connecte le drone, moteurs arrêtés, avec l’image directe.',true);return;}
  countdownStartedAt=performance.now();holdProgress(0,'5');message('Décollage dans 5 s : garde le bouton enfoncé, relâche pour annuler.');
}
async function launch(){
  launching=true;held=true;holdProgress(1,'…');
  try{await perform(async()=>{
    const g=await intent('prepare',{operation:'ground'});
    const confirmed=await intent('confirm_ground',{confirmation_token:g.confirmation_token});groundConfirmedAt=performance.now();
    if((confirmed.status||current).state==='fault')await intent('reset');
    const a=await intent('prepare',{operation:'arm'});lease=(await intent('arm',{confirmation_token:a.confirmation_token})).lease;sequence=0;
    const t=await intent('prepare',{operation:'takeoff',lease});
    if(!held||!focused()||!liveImage())throw new Error('Décollage annulé : onglet inactif ou image directe absente.');
    await intent('takeoff',{confirmation_token:t.confirmation_token,lease});
    $('deadman').textContent='Vol actif : Échap, « Atterrir » ou quitter l’onglet fait atterrir';$('deadman').classList.add('active');
    message('Décollage demandé.');
  });}catch{}finally{launching=false;holdProgress(0);if(!lease)held=false;}
}
function takeoffReadiness(){const ready=held&&!!challenge;$('confirm-takeoff').disabled=!ready;$('confirm-takeoff').textContent=held?'Décoller maintenant':'Maintiens Espace pour décoller';}
function release(){cancelCountdown();held=false;clearKeys();$('deadman').textContent='Commande inactive';$('deadman').classList.remove('active');takeoffReadiness();if(airborne())void requestLand();}
function validateProgram(program){
  const fields=(value,names)=>value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).sort().join(',')===names.split(',').sort().join(',');
  const finite=(value,min,max)=>typeof value==='number'&&Number.isFinite(value)&&value>=min&&value<=max;
  if(!fields(program,'version,finish,steps')||program.version!==1||program.finish!=='land'||!Array.isArray(program.steps)||program.steps.length<1||program.steps.length>32)throw new Error('Programme attendu : version 1, finish « land », de 1 à 32 étapes.');
  let budget=0;const channels=[];
  for(const step of program.steps){
    const minimumChannel=step?.minimum_channel===undefined?40:step.minimum_channel;
    if(fields(step,'kind,seconds')&&step.kind==='hold'&&finite(step.seconds,.2,5)){
      budget+=step.seconds+.1;channels.push([0,0,0,0]);
    }else if(fields(step,'kind,seconds,right,forward,up')&&step.kind==='translate'&&finite(step.seconds,.2,5)){
      const axes=[step.right,step.forward,step.up];
      if(!axes.every((value,index)=>Number.isInteger(value)&&Math.abs(value)<=(index<2?600:250))||!axes.some(Boolean))throw new Error('Translation : au moins un axe non nul, entiers entre −600 et 600 à l’horizontale (au-delà de 250 : essai de translation seulement), entre −250 et 250 à la verticale.');
      budget+=step.seconds+.1;channels.push([...axes,0]);
    }else if((fields(step,'kind,degrees,channel,timeout_seconds')||fields(step,'kind,degrees,channel,timeout_seconds,minimum_channel'))&&step.kind==='rotate'&&finite(step.degrees,5,360)&&Number.isInteger(step.channel)&&finite(Math.abs(step.channel),40,600)&&finite(step.timeout_seconds,.2,25)&&Number.isInteger(minimumChannel)&&finite(minimumChannel,40,Math.abs(step.channel))){
      budget+=step.timeout_seconds+.1;channels.push([0,0,0,step.channel]);
    }else throw new Error('Étape invalide : hold, translate ou rotate avec les champs et limites prévus.');
  }
  if(budget>30)throw new Error('Le budget total du programme dépasse 30 secondes.');
  return {program,budget,channels};
}
function translationAmplitude(){
  const maximum=Number.isInteger(current.limits?.maximum_channel)&&current.limits.maximum_channel>0?Math.min(current.limits.maximum_channel,600):0;
  const chosen=Number($('translation-amplitude').value);
  return Math.min(maximum,Number.isInteger(chosen)&&chosen>=300&&chosen<=600?chosen:600);
}
const GROUND_VALIDITY_SECONDS=5;let groundConfirmedAt=null;
const PROXIMITY_RANGE=8000,PROXIMITY_STALE_SECONDS=1;
function proximityAngle(index,count){return (360*index/Math.max(1,count-1)-90)*Math.PI/180;}
function renderProximity(p){
  const summary=$('proximity-summary'),canvas=$('proximity-canvas');
  const sectors=Array.isArray(p?.sectors_min_raw)?p.sectors_min_raw:null,count=Number.isInteger(p?.horizontal_count)?p.horizontal_count:0;
  const stale=!sectors||!(statusAge(p.age_seconds)<=PROXIMITY_STALE_SECONDS);
  const valid=sectors?sectors.map((value,index)=>({value,index})).filter(item=>Number.isInteger(item.value)):[];
  const nearest=valid.reduce((best,item)=>best===null||item.value<best.value?item:best,null);
  const vertical=name=>Number.isInteger(p?.[name])?p[name]:'—';
  summary.textContent=!sectors?'Aucune mesure reçue.':`${stale?'Mesure périmée · ':''}plus proche ${nearest?nearest.value:'—'} · haut ${vertical('up_raw')} · bas ${vertical('down_raw')} · ${valid.length}/${sectors.length} secteurs`;
  if(typeof canvas.getContext!=='function')return;
  const g=canvas.getContext('2d'),size=canvas.width,center=size/2,radius=center-12;
  g.clearRect(0,0,size,size);g.lineWidth=1;g.strokeStyle='#ffffff26';
  for(const fraction of [.25,.5,.75,1]){g.beginPath();g.arc(center,center,radius*fraction,0,2*Math.PI);g.stroke();}
  g.fillStyle='#a7f279';g.beginPath();g.moveTo(center,center-10);g.lineTo(center-6,center+6);g.lineTo(center+6,center+6);g.closePath();g.fill();
  if(!sectors)return;
  const step=count/sectors.length;
  g.fillStyle=stale?'#69738666':'#f06a5099';
  for(const {value,index} of valid){
    // The app's display angle already includes -90 degrees, so index 0 is
    // screen up (aircraft front as drawn by DJI Fly, physically unverified).
    const mid=proximityAngle((index+.5)*step,count),half=Math.PI/sectors.length;
    const r=radius*Math.min(1,value/PROXIMITY_RANGE),a0=mid-half,a1=mid+half;
    g.beginPath();g.moveTo(center,center);g.arc(center,center,r,a0,a1);g.closePath();g.fill();
  }
}
function programCompatible(){
  if(!loadedProgram||current.vertical_trial===true)return false;
  const maximum=current.limits?.maximum_channel;
  return Number.isInteger(maximum)&&maximum>0&&loadedProgram.channels.every(axes=>axes.every(value=>Math.abs(value)<=maximum)&&(current.yaw_trial!==true||(current.translation_trial===true?axes.slice(0,2).every(value=>Math.abs(value)<=600)&&axes[2]===0:axes.slice(0,3).every(value=>value===0))));
}
function canStartProgram(){
  const available=!mutation||(mutation.background&&['control','keepalive'].includes(mutation.action));
  return remoteTargets&&programCompatible()&&!programStarting&&!activeProgramId&&available&&current.remote_control?.program?.phase!=='running'&&!!lease&&held&&focused()&&liveImage()&&current.connected===true&&current.state==='flying'&&current.controller_owner?.available!==false&&current.recovery?.required!==true&&statusAge(current.telemetry?.component_age_seconds?.motion)<=evidenceLimit()&&statusAge(current.telemetry?.component_age_seconds?.control)<=evidenceLimit()&&statusAge(current.telemetry?.component_age_seconds?.battery)<=3;
}
function updateProgramInput(){
  loadedProgram=null;programError='';
  const text=$('program-json').value;
  if(typeof text==='string'&&text.trim()){
    try{
      if(new Blob([text]).size>8192)throw new Error('Le programme dépasse 8 192 octets.');
      loadedProgram=validateProgram(JSON.parse(text));
    }catch(error){programError=error instanceof SyntaxError?'JSON invalide. Vérifie le programme.':error.message;}
  }
  renderProgram();
}
async function loadProgramFile(){
  const serial=++programFileSerial,file=$('program-file').files?.[0];
  if(!file)return;
  try{
    if(file.size>8192)throw new Error('Le programme dépasse 8 192 octets.');
    const text=await file.text();
    if(serial!==programFileSerial)return;
    if(airborne()||programStarting||activeProgramId)throw new Error('Charge le fichier avant le vol.');
    $('program-json').value=text;updateProgramInput();
  }catch(error){if(serial===programFileSerial){loadedProgram=null;programError=error.message;renderProgram();}}
}
function renderProgram(){
  $('program-card').hidden=!remoteTargets;
  const report=current.remote_control?.program;
  if(activeProgramId&&(report?.program_id!==activeProgramId||report?.phase!=='running')){
    activeProgramId=null;
    if(airborne()){lease=null;release();}
  }
  const busy=programStarting||report?.phase==='running';
  $('program-json').readOnly=busy||airborne();$('program-file').disabled=busy||airborne();
  $('program-start').disabled=!canStartProgram();$('program-stop').disabled=!canRequestLand();
  $('program-summary').textContent=programError||(loadedProgram?`${loadedProgram.program.steps.length} étape(s) · budget maximal ${loadedProgram.budget.toFixed(1)} s · atterrissage demandé à la fin. Translations en consignes et durées, distances non étalonnées.`:'Translations en consignes et durées ; distances non étalonnées. Le parcours se termine par une demande d’atterrissage.');
  $('program-summary').classList.toggle('error',!!programError);
  $('program-progress').hidden=!report;
  if(report){
    $('program-progress').max=report.step_count||1;$('program-progress').value=report.completed_steps||0;
    const rotation=report.rotation||report.last_rotation;
    const angle=Number.isFinite(rotation?.progress_degrees)?` · rotation mesurée ${rotation.progress_degrees.toFixed(1)}° / ${rotation.target_degrees}°`:'';
    $('program-state').textContent=report.phase==='running'?`Parcours en cours · ${report.completed_steps} / ${report.step_count} étapes terminées${angle}`:report.phase==='motion_complete'?`Mouvements terminés${angle}. Atterrissage à vérifier.`:'Parcours interrompu. Vérifie le drone avant un nouvel essai.';
  }else $('program-state').textContent=programStarting?'Démarrage demandé…':loadedProgram?!programCompatible()?'Le programme dépasse les limites ou les axes autorisés pour cet essai.':canStartProgram()?'Prêt à démarrer le parcours.':'Programme chargé. Décollage séparé ; maintiens Espace en vol pour le démarrer.':programError?'Corrige le programme avant le vol.':'Aucun programme chargé.';
}
async function startProgram(){
  if(!canStartProgram())return;
  programStarting=true;renderProgram();
  try{
    const result=await intent('program_start',{lease,program:loadedProgram.program});
    if(typeof result.program_id!=='string'||!/^[0-9a-f]{24}$/.test(result.program_id))throw new Error('Le démarrage du parcours reste incertain. Atterrissage demandé.');
    activeProgramId=result.program_id;
    message('Parcours demandé. Les touches de déplacement reprennent la main.');
  }catch(error){if(error.name!=='ObsoleteMutation'){lease=null;release();message(error.message,true);}}
  finally{programStarting=false;renderProgram();}
}
function render(input){
  const s=input._client_received_at===undefined?conservativeStatus(input,0):input;
  if(s.controller_owner?.epoch===current.controller_owner?.epoch&&s.connection?.generation===current.connection?.generation&&Number.isFinite(s.now)&&Number.isFinite(current.now)&&s.now<current.now)return;
  const ownerLost=s.controller_owner?.available===false||s.controller_owner?.restart_available===true;
  const previousOwnerLost=current.controller_owner?.available===false||current.controller_owner?.restart_available===true;
  if((ownerLost&&!previousOwnerLost)||(s.recovery?.required===true&&current.recovery?.required!==true)||s.controller_owner?.epoch!==current.controller_owner?.epoch||s.connection?.generation!==current.connection?.generation)invalidateOperatorContext();
  current=s;statusAt=s._client_received_at;const c=s.connection||{}, cam=c.camera||{}, video=c.video||{}, t=s.telemetry||{};
  renderProximity(c.proximity);renderSafety(s);
  const recovery=s.recovery?.required===true, peerMatches=recoveryPeerMatches();
  const translationTrial=s.yaw_trial===true&&s.translation_trial===true,yawOnly=s.yaw_trial===true&&!translationTrial,verticalOnly=s.vertical_trial===true;
  const flightLimit=Number.isFinite(s.limits?.maximum_flight_seconds)?s.limits.maximum_flight_seconds:verticalOnly?10:30;
  const altitudeLimit=Number.isFinite(s.limits?.maximum_altitude_m)?s.limits.maximum_altitude_m:yawOnly||verticalOnly?1.5:3;
  const distanceLimit=Number.isFinite(s.limits?.maximum_distance_m)?s.limits.maximum_distance_m:5;
  $('movement-guide').hidden=yawOnly||verticalOnly;$('vertical-guide').hidden=yawOnly||verticalOnly;$('translation-control').hidden=!translationTrial;$('yaw-guide').hidden=verticalOnly;
  $('pilot-help').textContent=translationTrial?'Essai de translation : clique « Décoller » (5 s), puis W/S avancer/reculer, ←/→ gauche/droite, ↑/↓ monter/descendre, A/D ou J/L tourner, I/K caméra. Chaque tape dans la seconde ajoute 5 % de la vitesse maximale ; maintenir la touche donne 100 %. Montée/descente désactivées. Échap ou quitter l’onglet demande un atterrissage.':yawOnly?'Rotation seule : A/D ou J/L pour tourner. Déplacements et montée/descente désactivés. Échap ou quitter l’onglet demande un atterrissage.':verticalOnly?'Essai vertical : les commandes de déplacement et de rotation sont désactivées. Échap ou quitter l’onglet demande un atterrissage.':'Échap, quitter l’onglet ou perdre la liaison demande un atterrissage.';
  $('trial-limits').textContent=`Limites logicielles de l’essai : ${flightLimit} s · altitude relative ${altitudeLimit} m`+(s.acquisition_trial===true?' · acquisition verticale et rotation':translationTrial?' · translation horizontale bornée sans GPS':yawOnly?' · rotation seule':verticalOnly?' · vertical seul':` · distance ${distanceLimit} m`)+'. L’atterrissage reste à vérifier.';
  const active=!!c.worker_alive,fresh=statusAge(t.component_age_seconds?.motion)<=evidenceLimit(),controlFresh=statusAge(t.component_age_seconds?.control)<=evidenceLimit(),batteryFresh=statusAge(t.component_age_seconds?.battery)<=3;
  $('link-state').textContent=s.connected?'Connecté':active?'Connexion…':'Déconnecté';$('link-state').classList.toggle('connected',s.connected===true);
  $('connect').hidden=s.state!=='disconnected'||ownerLost;$('connect').disabled=active||recoveringOwner;
  $('connect').textContent=recovery?'Reconnecter pour vérifier le drone':'Connecter le drone';
  $('recover-owner').hidden=s.controller_owner?.restart_available!==true;$('recover-owner').disabled=recoveringOwner||s.controller_owner?.restart_available!==true;
  $('retry-connection').hidden=ownerLost||s.recovery?.connection_retry_available!==true;$('retry-connection').disabled=recoveringOwner||ownerLost||s.recovery?.connection_retry_available!==true;
  $('recovery-state').hidden=!recovery&&!ownerLost;
  $('recovery-state').textContent=ownerLost?(s.controller_owner?.restart_available===true?'Le contrôleur s’est arrêté. Reprends la connexion, puis vérifie le drone. Aucun mouvement ne sera repris.':'Le contrôleur ne répond plus. La reprise attend la confirmation de son arrêt. Vérifie le drone.'):
    s.recovery?.reason==='incident_storage_unavailable'?'La reprise ne peut pas vérifier le vol précédent. Les commandes restent bloquées. Vérifie le drone.':
    s.recovery?.peer_match===false?'Le drone connecté ne correspond pas au vol à vérifier. Les commandes restent bloquées.':
    s.connected&&!peerMatches?'La connexion vérifie encore le drone du vol précédent. Les commandes restent bloquées.':
    s.connected&&observedGrounded()?'Vol précédent non clos, mais le drone se signale posé, moteurs arrêtés : « Décoller » le clôt.':
    s.connected?'Vol précédent à vérifier : seuls l’atterrissage et la confirmation visuelle au sol sont disponibles.':'L’état du vol précédent reste inconnu. Reconnecte pour observer le drone et demander son atterrissage si nécessaire.';
  $('disconnect').hidden=s.state==='disconnected';$('disconnect').disabled=(!!s.possible_airborne&&!assumedGrounded(s))||airborne()||s.state==='landing';
  $('flight-state').textContent=(recovery||ownerLost)&&s.possible_airborne&&!observedGrounded()?'Vol à vérifier':states[s.state]||'Indisponible';
  $('battery').textContent=batteryFresh&&Number.isFinite(t.battery_percent)?`Batterie ${t.battery_percent} %`:'Batterie —';
  $('altitude').textContent=fresh&&Number.isFinite(t.altitude_m)?`${t.altitude_m.toFixed(1)} m`:'—';
  $('distance').textContent=fresh&&Number.isFinite(t.distance_m)?`${t.distance_m.toFixed(1)} m`:'—';
  $('hold-takeoff').disabled=!launching&&countdownStartedAt===null&&!holdEligible();
  const groundLeft=groundConfirmedAt===null?null:Math.ceil(GROUND_VALIDITY_SECONDS-(performance.now()-groundConfirmedAt)/1000);
  $('ground-state').textContent=fresh&&t.grounded===true?(groundLeft!==null&&groundLeft>0?`Confirmé · ${groundLeft} s`:'Confirmé'):s.possible_airborne?'À vérifier':'À confirmer';
  $('image-state').textContent=s.synthetic?'SIMULATION LOCALE':liveImage()?'● EN DIRECT':frameUrl?'DERNIÈRE IMAGE':'EN ATTENTE';$('image-state').classList.toggle('live',liveImage());
  $('caption').textContent=s.synthetic?'Données de test locales':liveImage()?'Image reçue du Neo 2':frameUrl?'Image conservée · retour direct inactif':'Aucune image reçue';
  for(const [id,action] of [['pitch','pitch'],['recenter','recenter'],['photo','photo'],['record','record'],['stop-record','stop_record']])$(id).disabled=recovery||ownerLost||!controlFresh||!(cam.ready&&cam.capabilities?.[action])||!!cam.pending;
  $('photo').disabled||=cam.recording===true;$('record-state').hidden=cam.recording!==true;
  if(Number.isFinite(cam.commanded_pitch)&&document.activeElement!==$('pitch')){$('pitch').value=cam.commanded_pitch;$('pitch-label').textContent=`${cam.commanded_pitch}°`;}
  $('camera-command').textContent=cam.last_command?({sent:'Commande transmise',sent_unconfirmed:'Mouvement transmis · à vérifier sur l’image',acknowledged:'Réception confirmée',timed_out:'Délai de réponse dépassé',queued:'Commande en attente',scheduled:'Prête à envoyer',waiting_mode:'Préparation de la capture',rejected:'Commande refusée',expired:'Commande expirée',cancelled:'Commande annulée'}[cam.last_command.state]||'Commande en cours'):cam.ready?'Caméra disponible.':s.connected?'Préparation des commandes caméra…':'Commande disponible après connexion.';
  $('ground').disabled=ownerLost||!peerMatches||!(fresh&&t.motors_on===false&&t.flying===false&&['not_ready','ready','landing','fault'].includes(s.state));
  $('arm').disabled=recovery||ownerLost||!fresh||!controlFresh||!batteryFresh||s.state!=='ready';$('arm').hidden=s.state==='armed';$('disarm').hidden=s.state!=='armed';
  $('takeoff').disabled=recovery||ownerLost||!fresh||!controlFresh||!batteryFresh||s.state!=='armed'||!lease||!liveImage();$('land').disabled=ownerLost||!canRequestLand();$('force-land').hidden=observedGrounded()||!(s.possible_airborne&&['landing','fault'].includes(s.state));$('force-land').disabled=ownerLost||!canRequestLand();$('reset').hidden=recovery||s.state!=='fault'||!!s.possible_airborne||t.grounded!==true;
  $('land').textContent=s.possible_airborne&&['landing','fault'].includes(s.state)?'↓ Demander à nouveau l’atterrissage':'↓ Atterrir';
  const landingConfirmation=s.landing_confirmation||{};
  $('confirm-landing').hidden=landingConfirmation.needed!==true;
  $('confirm-landing').disabled=landingConfirmationBusy||!canConfirmLanding();
  $('landing-confirmation-state').hidden=landingConfirmation.needed!==true;
  $('landing-confirmation-state').textContent=canConfirmLanding()?'Le drone attend ta confirmation pour finir sa descente. Vérifie que la zone sous lui est libre.':'La confirmation attend des données récentes du drone.';
  $('readiness').textContent=s.possible_airborne&&s.state==='fault'?'Atterrissage non confirmé. Si le drone vole encore et la liaison est active, demande à nouveau l’atterrissage. Confirme le sol seulement après son arrêt.':s.state==='armed'?'Décollage en préparation.':s.state==='ready'?'Données disponibles et sol confirmé. Tu peux autoriser un essai.':'Confirme visuellement que le drone est posé, moteurs arrêtés. Le décollage attend aussi une position valide et une image directe.';
  if(s.vertical_trial===true&&!(s.possible_airborne&&s.state==='fault'))$('readiness').textContent=`Essai vertical expérimental : commandes de déplacement désactivées. Limites logicielles de ${flightLimit} s et ${altitudeLimit} m ; l’atterrissage reste à vérifier. Vérifie l’image directe, puis clique « Décoller ».`;
  if(yawOnly&&!verticalOnly&&!(s.possible_airborne&&s.state==='fault'))$('readiness').textContent=`Essai de rotation seule : A/D pour tourner. Déplacements et montée/descente désactivés. Limites logicielles de ${flightLimit} s et ${altitudeLimit} m ; l’atterrissage reste à vérifier. Vérifie l’image directe, puis clique « Décoller ».`;
  if(active&&c.control_setup?.state==='failed'){$('camera-command').textContent='Commandes indisponibles pour cette session.';$('readiness').textContent=s.possible_airborne?'La liaison de commande est indisponible. Utilise les commandes DJI habituelles pour atterrir. Confirme le sol après l’arrêt.':'La préparation des commandes n’a pas abouti. Vérifie le drone au sol avant une nouvelle connexion.';}
  if(recovery||ownerLost){lease=null;held=false;clearKeys();if(challenge)cancelConfirmation();$('readiness').textContent=$('recovery-state').textContent;$('camera-command').textContent='Commandes caméra suspendues pendant la vérification du drone.';}
  if(!['armed','taking_off','flying'].includes(s.state)){lease=null;if(challenge)cancelConfirmation();}
  renderProgram();
  if(c.error)message(reasons[c.error]||(s.possible_airborne?'La liaison est interrompue et l’atterrissage reste à vérifier.':'La connexion n’a pas abouti. Vérifie le drone au sol avant un nouvel essai.'),true);
}
async function refresh(){if(refreshing)return;refreshing=true;try{render(await api('status'));}catch(e){lease=null;release();message(e.message,true);}finally{refreshing=false;$('clock').textContent=new Date().toLocaleTimeString('fr-FR');}}
async function frame(){
  if(frameBusy||recoveringOwner||!current.connection?.video?.preview_available)return;
  frameBusy=true;const generation=current.connection.generation,context=operatorContext,start=performance.now();
  try{
    const r=await fetch(apiPrefix+'/frame',{headers:authorization,cache:'no-store',signal:AbortSignal.timeout(1500)});
    if(!r.ok||context!==operatorContext||generation!==current.connection?.generation)return;
    const servedGeneration=r.headers.get('X-Neo2-Connection-Generation'),ageHeader=r.headers.get('X-Neo2-Frame-Age-Seconds'),id=r.headers.get('X-Neo2-Frame-Id');
    const age=ageHeader===null||ageHeader.trim()===''?NaN:Number(ageHeader);
    if(servedGeneration!==generation||!Number.isFinite(age)||age<0||typeof id!=='string'||!id||id===frameId){await r.body?.cancel();return;}
    const next=URL.createObjectURL(await r.blob());
    await new Promise((resolve,reject)=>{const probe=new Image();probe.onload=resolve;probe.onerror=reject;probe.src=next;}).catch(e=>{URL.revokeObjectURL(next);throw e;});
    const received=performance.now(),elapsed=(received-start)/1000;
    if(context!==operatorContext||generation!==current.connection?.generation||!Number.isFinite(elapsed)||elapsed<0){URL.revokeObjectURL(next);return;}
    $('preview').src=next;$('preview').hidden=false;$('empty-preview').hidden=true;if(frameUrl)URL.revokeObjectURL(frameUrl);
    frameUrl=next;frameAt=received;frameAgeSeconds=age+elapsed;frameId=id;frameGeneration=generation;
  }catch{}finally{frameBusy=false;}
}
async function renew(){
  if(renewing||mutation||recoveringOwner||current.recovery?.required===true||!lease||!focused())return;
  if(statusAge(current.telemetry?.component_age_seconds?.motion)>evidenceLimit()||statusAge(current.telemetry?.component_age_seconds?.control)>evidenceLimit())return;
  if(!['armed','taking_off','flying'].includes(current.state))return;
  if(airborne()&&!held){void requestLand();return;}
  renewing=true;try{
    const manualKeys=['ArrowRight','ArrowLeft','ArrowUp','ArrowDown','KeyR','KeyF','KeyE','KeyA'].some(key=>keys.has(key)||taps.get(key)?.length);
    if(activeProgramId&&!manualKeys)await intent('program_keepalive',{lease,program_id:activeProgramId},{background:true});
    else if(current.state==='flying'&&held&&current.vertical_trial!==true){
      const axis=(a,b,amplitude=250)=>(Number(keys.has(a))-Number(keys.has(b)))*amplitude;
      // Stop climbing 0.3 m below the trial ceiling instead of tripping its failsafe.
      const ceiling=current.limits?.maximum_altitude_m,altitude=current.telemetry?.altitude_m;
      const climb=up=>up>0&&!(Number.isFinite(ceiling)&&Number.isFinite(altitude)&&altitude<ceiling-.3)?0:up;
      const yawMaximum=Number.isInteger(current.limits?.maximum_channel)&&current.limits.maximum_channel>0?Math.min(current.limits.maximum_channel,600):0;
      const yaw=gradedAxis('KeyE','KeyA',yawMaximum),horizontal=translationAmplitude();
      const channels=current.yaw_trial===true&&current.translation_trial===true?[gradedAxis('ArrowRight','ArrowLeft',horizontal),gradedAxis('ArrowUp','ArrowDown',horizontal),climb(gradedAxis('KeyR','KeyF',400)),yaw]:current.yaw_trial===true?[0,0,0,yaw]:[axis('ArrowRight','ArrowLeft'),axis('ArrowUp','ArrowDown'),axis('KeyR','KeyF'),axis('KeyE','KeyA')];
      activeProgramId=null;
      await intent('control',{lease,sequence:sequence++,channels},{background:true});
    }
    else await intent('keepalive',{lease},{background:true});
  }catch(e){if(e.name!=='ObsoleteMutation'){lease=null;release();message(e.message,true);}}finally{renewing=false;}
}
$('connect').onclick=()=>perform(async()=>{await intent('open');message('Connexion au drone…');});
$('recover-owner').onclick=requestOwnerRecovery;
$('retry-connection').onclick=requestConnectionRetry;
// The aircraft is assumed grounded when its telemetry says motors off and
// not flying; the click then carries the ground statement before closing.
function assumedGrounded(s){const t=s.telemetry||{};return s.connected===true&&(s.recovery?.required!==true||s.recovery.peer_match===true)&&!['taking_off','flying','landing'].includes(s.state)&&t.motors_on===false&&t.flying===false;}
$('disconnect').onclick=()=>perform(async()=>{
  if(current.possible_airborne&&assumedGrounded(current)){const g=await intent('prepare',{operation:'ground'});await intent('confirm_ground',{confirmation_token:g.confirmation_token});}
  await intent('close');message('Fermeture de la connexion…');
});
$('ground').onclick=()=>perform(async()=>{
  // Count validity from before the request: the server attests later, so
  // the displayed remaining time never exceeds its 5 s window.
  const sent=performance.now();const p=await intent('prepare',{operation:'ground'});
  const confirmed=await intent('confirm_ground',{confirmation_token:p.confirmation_token});groundConfirmedAt=sent;
  const after=confirmed.status||current;
  // In a ground fault the same statement is the precondition of reset; send
  // it now instead of making the operator race the window with a second click.
  if(after.state==='fault'&&after.possible_airborne===false&&after.recovery?.required!==true){
    await intent('reset');message('Sol confirmé, défaut levé. Autorise puis décolle dans les 5 s.');
  }else message('Sol confirmé pour 5 s : autorise puis décolle dans ce délai.');
});
// The ground attestation lasts 5 s: authorising also opens the takeoff
// confirmation so that only holding Space and one click remain.
$('arm').onclick=()=>perform(async()=>{const p=await intent('prepare',{operation:'arm'});lease=(await intent('arm',{confirmation_token:p.confirmation_token})).lease;sequence=0;await openTakeoff();message('Essai autorisé : maintiens Espace et décolle.');});
$('disarm').onclick=()=>perform(()=>intent('disarm',{lease}));$('reset').onclick=()=>perform(()=>intent('reset'));
async function openTakeoff(){challenge=await intent('prepare',{operation:'takeoff',lease});$('takeoff-dialog').showModal();takeoffReadiness();confirmationTimer=setTimeout(cancelConfirmation,5000);}
$('takeoff').onclick=()=>perform(openTakeoff);
$('cancel-takeoff').onclick=cancelConfirmation;$('takeoff-dialog').addEventListener('cancel',cancelConfirmation);
$('confirm-takeoff').onclick=()=>perform(async()=>{if(!held||!focused()||!challenge||!liveImage())throw new Error('Maintiens Espace et vérifie le retour direct pour confirmer.');const p=challenge;cancelConfirmation();await intent('takeoff',{confirmation_token:p.confirmation_token,lease});message('Décollage demandé. Maintiens Espace.');});
$('land').onclick=requestLand;
$('confirm-landing').onclick=requestLandingConfirmation;
$('force-land').onclick=requestForceLand;
$('program-json').oninput=()=>{programFileSerial++;updateProgramInput();};$('program-file').onchange=loadProgramFile;
$('program-start').onclick=startProgram;$('program-stop').onclick=requestLand;
for(const [id,action] of [['recenter','recenter'],['photo','photo'],['record','record'],['stop-record','stop_record']])$(id).onclick=()=>perform(async()=>{await api('camera',{action,parameters:{}});message('Commande caméra demandée.');});
$('translation-amplitude').oninput=()=>{$('translation-amplitude-label').textContent=String(translationAmplitude());};
// Hand the arrow keys back to piloting once the slider is set.
$('translation-amplitude').onchange=()=>$('translation-amplitude').blur();
// I/K tilt the camera by 5 degrees within the gimbal limits (the Neo 2
// gimbal command carries pitch only).
const CAMERA_STEP_DEGREES=5;let cameraKeyBusy=false;
function cameraPitchStep(direction){
  const cam=current.connection?.camera||{},limits=cam.pitch_limits||{minimum:-30,maximum:0};
  if(cameraKeyBusy||!cam.ready||!cam.capabilities?.pitch||cam.pending)return null;
  const base=Number.isFinite(cam.commanded_pitch)?cam.commanded_pitch:Number($('pitch').value)||0;
  const next=Math.max(limits.minimum,Math.min(limits.maximum,base+direction*CAMERA_STEP_DEGREES));
  if(next===base)return null;
  cameraKeyBusy=true;$('pitch').value=next;$('pitch-label').textContent=`${next}°`;
  return api('camera',{action:'pitch',parameters:{degrees:next}}).catch(()=>{}).finally(()=>{cameraKeyBusy=false;return refresh();});
}
$('pitch').oninput=()=>{$('pitch-label').textContent=`${$('pitch').value}°`;};$('pitch').onchange=()=>perform(()=>api('camera',{action:'pitch',parameters:{degrees:Number($('pitch').value)}}));
// Physical keys -> internal axis codes (right: ArrowRight/ArrowLeft,
// forward: ArrowUp/ArrowDown, up: KeyR/KeyF, turn right: KeyE/KeyA).
// W/S forward/back, arrows left/right and up/down, A/D or J/L turn.
const KEY_ALIASES={KeyW:'ArrowUp',KeyS:'ArrowDown',ArrowUp:'KeyR',ArrowDown:'KeyF',KeyD:'KeyE',KeyL:'KeyE',KeyJ:'KeyA'};
const keyCode=e=>KEY_ALIASES[e.code]||e.code;
window.addEventListener('keydown',e=>{if(e.code==='Escape'){release();cancelConfirmation();return;}if(e.target.matches('input,textarea,select'))return;if(e.code==='KeyI'||e.code==='KeyK'){e.preventDefault();void cameraPitchStep(e.code==='KeyI'?1:-1);return;}const code=keyCode(e);const translation=current.translation_trial===true&&current.vertical_trial!==true;if((current.yaw_trial===true||current.vertical_trial===true)&&[...(translation?[]:['ArrowUp','ArrowDown','ArrowLeft','ArrowRight','KeyR','KeyF']),...(current.vertical_trial===true?['KeyA','KeyE']:[])].includes(code)){e.preventDefault();return;}if(['Space','ArrowUp','ArrowDown','ArrowLeft','ArrowRight','KeyR','KeyF','KeyA','KeyE'].includes(code)){e.preventDefault();keys.add(code);if(code!=='Space'&&!e.repeat){const at=performance.now();taps.set(code,[...(taps.get(code)||[]),at]);pressedAt.set(code,at);}}});
window.addEventListener('keyup',e=>{const code=keyCode(e);const down=pressedAt.get(code);if(down!==undefined&&performance.now()-down>=FULL_HOLD_MS)taps.delete(code);keys.delete(code);pressedAt.delete(code);if(e.code==='Space')e.preventDefault();});
// Press starts the countdown at once; releasing before it ends cancels the
// takeoff, releasing afterwards does nothing. The click that follows a
// pointer press is ignored; keyboard activation (detail 0) toggles it.
$('hold-takeoff').addEventListener('pointerdown',e=>{
  if(e.button!==0||$('hold-takeoff').disabled||countdownStartedAt!==null||launching)return;
  e.preventDefault();$('hold-takeoff').setPointerCapture?.(e.pointerId);startCountdown();
});
for(const type of ['pointerup','pointercancel','lostpointercapture'])
  $('hold-takeoff').addEventListener(type,()=>cancelCountdown(countdownStartedAt===null?null:'Décollage annulé : bouton relâché avant 5 s.'));
$('hold-takeoff').onclick=e=>{if(!e?.detail)startCountdown();};
setInterval(holdTick,50);
window.addEventListener('blur',release);document.addEventListener('visibilitychange',()=>{if(document.hidden)release();});
await refresh();setInterval(refresh,200);setInterval(frame,200);setInterval(renew,100);setInterval(()=>{if(current._client_received_at!==undefined)render(current)},100);
