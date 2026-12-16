(() => {
  const cfg = window.FOUNDRR_SUPABASE_URL && window.FOUNDRR_SUPABASE_ANON_KEY;
  const $ = (id) => document.getElementById(id);
  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  let sb, user, profile, promoCountdownInterval=null, suggestedInstallmentKobo=0, authMode='login', resendTimer=null, recoveryPending=false;
  const notify = (msg, bad=false) => { const el=$('toast'); el.textContent=msg; el.classList.remove('hidden'); el.style.borderColor=bad?'#b95d55':'var(--gold)'; setTimeout(()=>el.classList.add('hidden'),4800); };
  const authMessage = (msg,bad=false) => { const el=$('authMsg'); el.textContent=msg; el.className='notice '+(bad?'bad':'good'); };
  const formatNaira = kobo => '₦'+(Number(kobo||0)/100).toLocaleString('en-NG',{maximumFractionDigits:2});
  async function copyLink(value){try{await navigator.clipboard.writeText(value);return true;}catch{const input=document.createElement('textarea');input.value=value;input.setAttribute('readonly','');input.style.position='fixed';input.style.opacity='0';document.body.appendChild(input);input.select();let copied=false;try{copied=document.execCommand('copy');}finally{input.remove();}return copied;}}
  const slugify = s => s.toLowerCase().trim().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'');
  function updatePromoCountdown(deadline){
    const el=$('promoCountdown'),homeEl=$('homePromoCountdown');
    if(promoCountdownInterval){clearInterval(promoCountdownInterval);promoCountdownInterval=null;}
    if(!el||!Number.isFinite(deadline)){if(el)el.textContent='';return;}
    const tick=()=>{
      const left=deadline-Date.now();
      if(left<=0){el.textContent='The 30-day promotional period has ended.';if(homeEl)homeEl.textContent='The 30-day promotional window has ended.';clearInterval(promoCountdownInterval);promoCountdownInterval=null;loadPayments();return;}
      const seconds=Math.floor(left/1000),days=Math.floor(seconds/86400),hours=Math.floor((seconds%86400)/3600),minutes=Math.floor((seconds%3600)/60),secs=seconds%60;
      const label=`Time left to complete the ₦14,997 total: ${days}d ${hours}h ${minutes}m ${secs}s`;
      el.textContent=label;if(homeEl)homeEl.textContent=label;
    };
    tick();promoCountdownInterval=setInterval(tick,1000);
  }
  function switchPane(name){ const fullOnly=['university','calendar','communities','swipe','vault','resource-vault']; if(fullOnly.includes(name)&&profile?.access_tier!=='full'&&profile?.role!=='admin'){notify('Full member resources unlock only after the applicable payment is verified.',true);name='payments';} document.querySelectorAll('.pane').forEach(x=>x.classList.toggle('hidden',x.id!==`pane-${name}`)); document.querySelectorAll('.nav').forEach(x=>x.classList.toggle('active',x.dataset.pane===name)); if(name==='admin'&&profile?.role==='admin') loadAdmin(); }
  async function init(){
    if(!cfg||!window.supabase){ $('authMsg').textContent='Supabase connection settings are not loaded. Check supabase-config.js and network access.'; $('authMsg').classList.remove('hidden'); return; }
    sb=window.supabase.createClient(window.FOUNDRR_SUPABASE_URL,window.FOUNDRR_SUPABASE_ANON_KEY);
    recoveryPending=/type=recovery/i.test(location.hash);
    if(recoveryPending) showAuthState('recoveryPanel');
    sb.auth.onAuthStateChange((event,session)=>{ if(event==='PASSWORD_RECOVERY'){recoveryPending=true;showAuthState('recoveryPanel');} else if(session?.user&&!recoveryPending) setUser(session.user); else if(!session?.user) resetUI(); });
    const {data:{session}}=await sb.auth.getSession();
    if(session?.user&&!recoveryPending) await setUser(session.user);
    const params=new URLSearchParams(location.search),ref=params.get('reference')||params.get('trxref');
    if(params.get('payment')==='return'&&ref){$('reference').value=ref; switchPane('payments'); if(session?.user) await verifyReference(ref); history.replaceState({},'',location.pathname);}
  }
  function resetUI(){ if(promoCountdownInterval){clearInterval(promoCountdownInterval);promoCountdownInterval=null;} user=null;profile=null;$('promoCountdown').textContent='';$('signedAs').textContent='Not signed in';$('authArea').classList.remove('hidden');$('memberApp').classList.add('hidden');$('signout').classList.add('hidden');$('adminNav').classList.add('hidden'); }
  async function setUser(u){ user=u; $('signedAs').textContent=u.email||''; $('authArea').classList.add('hidden');$('memberApp').classList.remove('hidden');$('signout').classList.remove('hidden'); await loadProfile(); }
  async function loadProfile(){
    const {data,error}=await sb.from('profiles').select('*').eq('id',user.id).single();
    if(error){notify('Signed in, but profile could not load: '+error.message,true);return;}
    profile=data; $('adminNav').classList.toggle('hidden',profile.role!=='admin');
    $('welcome').innerHTML=`<div class="row"><div><span class="eyebrow">Member overview</span><h2 style="margin:7px 0">Welcome, ${esc(profile.display_name||user.email.split('@')[0])}</h2><p class="muted" style="margin:0">Membership: <span class="pill">${esc(profile.access_tier.toUpperCase())}</span> · ${esc(profile.plan_code.replaceAll('_',' '))}</p></div><div class="pill">${profile.role==='admin'?'ADMIN':'FOUNDRR MEMBER'}</div></div>`;
    const paymentStat=profile.access_tier==='full'?'<span class="muted">Membership</span><b>Paid &amp; verified</b><small class="hint">Lifetime full access</small>':'<span class="muted">Payment status</span><b>See payment details</b><small class="hint">Verified total and remaining balance are in Payments &amp; upgrade</small>';
    $('stats').innerHTML=`<div class="stat"><span class="muted">Reading room</span><b>${profile.reader_access_granted_at?'Active':'Not active'}</b><small class="hint">Lifetime books & blogs</small></div><div class="stat"><span class="muted">Full vault</span><b>${profile.access_tier==='full'?'Active':'Locked'}</b><small class="hint">${profile.full_access_granted_at?'Lifetime full access':'Unlock when full amount is verified'}</small></div><div class="stat">${paymentStat}</div>`;
    $('vaultList').innerHTML=profile.access_tier==='full'?'<div class="section-title"><h2>50 Hot Products</h2><span class="pill">MEMBER CATALOG</span></div><p class="muted">The supplied source advertises 50 products, but only 44 direct product entries were present in its catalog when reviewed. Six items need source links before the list can be complete. Product access links are copied, never opened automatically.</p><div class="field" style="max-width:440px;margin:14px 0"><label for="productSearch">Search product library</label><input id="productSearch" type="search" placeholder="Search by title or category"></div><div id="vaultProducts" class="content-list"></div>':'<h2>50 Hot Products</h2><p class="muted">Full product access becomes available only after the applicable membership total is verified. Your reader access remains available if active.</p><button class="btn goto" data-go="payments">View upgrade options</button>';
    await Promise.all([loadContent(),loadPayments()]);
    if(location.hash==='#admin'&&profile.role==='admin') switchPane('admin');
    else if(location.hash==='#payments') switchPane('payments');
  }
  async function loadContent(){
    const box=$('contentList'); if(!profile||profile.access_tier==='none'){box.innerHTML='<div class="notice">Your reading room will appear here after the ₦2,000 payment is confirmed.</div>';return;}
    const {data,error}=await sb.from('content_items').select('*').eq('is_published',true).order('published_at',{ascending:false});
    if(error){box.innerHTML=`<div class="notice bad">Could not load content: ${esc(error.message)}</div>`;return;}
    const items=(data||[]).filter(x=>profile.access_tier==='full'||x.minimum_tier==='reader');
    if(!items.length){box.innerHTML='<div class="notice">No books or blog posts have been published yet.</div>';return;}
    box.innerHTML=''; for(const item of items){const article=document.createElement('article');article.className='item';article.innerHTML=`<div class="row"><div><h3>${esc(item.title)}</h3><small class="hint">${esc(item.content_type.toUpperCase())} · ${esc(item.minimum_tier)} access · ${item.published_at?new Date(item.published_at).toLocaleDateString('en-NG'):''}</small></div><span class="pill">${esc(item.minimum_tier.toUpperCase())}</span></div><p>${esc(item.excerpt||'')}</p><div class="itembody">${item.content_type==='blog'?esc(item.body_markdown):''}</div>${item.content_type==='pdf'?'<button class="btn ghost small">Open private PDF</button>':''}`;
      if(item.content_type==='pdf') article.querySelector('button').onclick=async()=>{const {data:link,error}=await sb.storage.from('foundrr-content').createSignedUrl(item.storage_path,300); if(error)notify(error.message,true); else window.open(link.signedUrl,'_blank','noopener');}; box.appendChild(article); }
  }
  async function loadVault(){
    if(profile?.access_tier!=='full')return;
    const productBox=$('vaultProducts');
    if(!productBox)return;
    const {data,error}=await sb.from('vault_products').select('*').eq('is_active',true).order('display_order');
    if(error){productBox.innerHTML=`<div class="notice bad">Could not load member products: ${esc(error.message)}</div>`;return;}
    productBox.innerHTML=(data||[]).map(p=>`<article class="item" data-vault-search="${esc((p.title+' '+p.category).toLowerCase())}"><div class="row"><div><h3>${esc(p.title)}</h3><small class="hint">${esc(p.category)}</small></div><button class="btn ghost small" type="button" data-copy-link="${esc(p.destination_url)}">Copy link</button></div>${p.description&&!p.description.includes('Description and selling price to be confirmed')?`<p>${esc(p.description)}</p>`:''}</article>`).join('')||'<p>No active member products yet.</p>';
    const search=$('productSearch');
    if(search)search.oninput=()=>{const q=search.value.trim().toLowerCase();productBox.querySelectorAll('[data-vault-search]').forEach(card=>card.classList.toggle('hidden',!card.dataset.vaultSearch.includes(q)));};
  }
  async function loadPayments(){
    const result=await sb.from('membership_payments').select('provider_reference,payment_kind,amount_kobo,installment_number,status,verified_at,created_at').eq('user_id',user.id).order('created_at',{ascending:false});
    if(result.error){$('paymentList').innerHTML=`<div class="notice bad">Could not load payment records: ${esc(result.error.message)}</div>`;return;}
    const rows=result.data||[], paidTotal=rows.filter(p=>p.status==='success').reduce((s,p)=>s+Number(p.amount_kobo||0),0);
    const readerDate=profile.reader_access_granted_at?Date.parse(profile.reader_access_granted_at):NaN;
    const deadline=Number.isFinite(readerDate)?readerDate+30*24*60*60*1000:null;
    const readerPlan=profile.access_tier==='reader'&&profile.plan_code==='reader_installment';
    const expired=deadline!==null&&Date.now()>=deadline;
    const promoRemaining=Math.max(0,1499700-paidTotal), standardRemaining=Math.max(0,3500000-paidTotal);
    const standardEligible=readerPlan&&deadline!==null&&expired&&standardRemaining>0;
    const promoEligible=readerPlan&&deadline!==null&&!expired&&promoRemaining>0;
    const homeTarget=standardEligible||paidTotal>=3500000?3500000:1499700;
    const homeRemaining=profile.access_tier==='full'?0:Math.max(0,homeTarget-paidTotal);
    const homePercent=profile.access_tier==='full'?100:Math.min(100,Math.round((paidTotal/homeTarget)*100));
    if($('homePaid'))$('homePaid').textContent=formatNaira(paidTotal);
    if($('homeTarget'))$('homeTarget').textContent=formatNaira(homeTarget);
    if($('homeRemaining'))$('homeRemaining').textContent=formatNaira(homeRemaining);
    if($('homeProgressFill'))$('homeProgressFill').style.width=homePercent+'%';
    const homeProgress=$('homeProgressFill')?.parentElement;if(homeProgress){homeProgress.setAttribute('aria-valuenow',String(homePercent));homeProgress.setAttribute('aria-valuetext',`${homePercent}% of the current target`);}
    if($('homeAccessStatus'))$('homeAccessStatus').textContent=profile.access_tier==='full'?'Full vault access is active. Your membership has been verified.':standardEligible?'Your 30-day offer ended; verified payments remain credited toward full access.':promoEligible?'Your verified payments count toward the ₦14,997 launch target.': 'Your payment progress updates after Paystack verification.';
    if($('homePromoCountdown')&&!promoEligible){$('homePromoCountdown').textContent=profile.access_tier==='full'?'Lifetime full access is active.':standardEligible?'The 30-day offer has ended. Continue toward ₦35,000 at your pace.':'The timer starts after your ₦2,000 reader payment is verified.';}
    updatePromoCountdown(promoEligible?deadline:null);
    if(profile.access_tier==='full')$('payStatus').textContent='Full vault access is active.';
    else if(readerPlan&&deadline===null)$('payStatus').textContent='Your reader period start date could not be loaded. Contact FOUNDRR support before paying.';
    else if(standardEligible)$('payStatus').textContent=`The 30-day promotional period has ended. Verified payments count toward ₦35,000; paid so far: ${formatNaira(paidTotal)}; remaining: ${formatNaira(standardRemaining)}. You may continue with flexible payments; there is no further deadline.`;
    else if(promoEligible)$('payStatus').textContent=`Verified payments so far: ${formatNaira(paidTotal)} of ₦14,997. Remaining promotional balance: ${formatNaira(promoRemaining)}. Choose any amount to pay; full access unlocks only when the total is verified.`;
    else $('payStatus').textContent='Choose a membership option. Access is granted only after Paystack verifies payment.';
    $('installmentBox').classList.toggle('hidden',!readerPlan);
    $('standardInstallmentControls').classList.toggle('hidden',!((promoEligible||standardEligible)));
    if(readerPlan&&deadline===null)$('installmentBox').textContent='Reader payment date is missing. Contact FOUNDRR support before making another payment.';
    else if(standardEligible)$('installmentBox').textContent=`The promotional window has ended. Your target is now ₦35,000; verified payments are credited and flexible amounts are accepted. Remaining balance: ${formatNaira(standardRemaining)}.`;
    else if(promoEligible)$('installmentBox').textContent=`During the 30-day promotion, choose any amount toward ₦14,997. Your ₦2,000 reader payment and all other verified payments count toward the total. Current remaining balance: ${formatNaira(promoRemaining)}.`;
    const readerButton=document.querySelector('[data-checkout="reader_entry"]');
    const promoButton=document.querySelector('[data-checkout="full_promo"]');
    const standardButton=document.querySelector('[data-checkout="full_standard"]');
    if(readerButton)readerButton.disabled=profile.access_tier!=='none'||paidTotal>0;
    if(promoButton){promoButton.disabled=profile.access_tier==='full'||(readerPlan&&expired);promoButton.textContent=readerPlan?'Pay remaining promotional balance':'Pay ₦14,997 once';}
    if(standardButton){standardButton.disabled=profile.access_tier==='full'||!standardEligible;standardButton.textContent=standardEligible?'Pay remaining standard balance':'₦35,000 after 30 days';}
    const amountInput=$('standardInstallmentAmount'),amountLabel=$('installmentAmountLabel'),installmentButton=$('startInstallment');
    const suggestedText=$('suggestedInstallmentText'),suggestedButton=$('useSuggestedInstallment');
    const currentRemaining=expired?standardRemaining:promoRemaining;
    if(amountInput)amountInput.max=(currentRemaining/100).toFixed(2);
    if(amountLabel)amountLabel.textContent=expired?'Choose any amount toward the ₦35,000 balance (₦)':'Choose any amount toward the ₦14,997 balance (₦)';
    if(installmentButton)installmentButton.textContent=expired?'Pay this amount toward ₦35,000':'Pay this amount toward ₦14,997';
    suggestedInstallmentKobo=promoEligible?Math.min(185700,promoRemaining):0;
    if(suggestedButton){suggestedButton.classList.toggle('hidden',!promoEligible);suggestedButton.textContent=suggestedInstallmentKobo===185700?'Use suggested ₦1,857':'Use remaining '+formatNaira(suggestedInstallmentKobo);}
    if(suggestedText){
      if(!promoEligible)suggestedText.textContent='';
      else if(paidTotal===200000&&promoRemaining===1299700)suggestedText.textContent='Optional suggested split: ₦1,857 six times, then ₦1,855 for the final payment. You may choose any amount instead.';
      else suggestedText.textContent=`Optional suggested next payment: ${formatNaira(suggestedInstallmentKobo)}. Your final payment is capped at the exact remaining balance; any amount is accepted.`;
    }
    $('paymentList').innerHTML='<h3>Your payments</h3>'+((rows).map(p=>`<div class="item row"><div><b>${esc(p.payment_kind.replaceAll('_',' '))}</b><div class="hint">${esc(p.provider_reference)} · ${new Date(p.created_at).toLocaleString('en-NG')}</div></div><div>${formatNaira(p.amount_kobo)} · <span class="pill">${esc(p.status.toUpperCase())}</span></div></div>`).join('')||'<p class="muted">No payment records yet.</p>');
    if(profile.access_tier==='full') loadVault();
  }
  async function startMembershipCheckout(kind,button){
    if(button)button.disabled=true;
    const {data,error}=await sb.functions.invoke('start-membership-checkout',{body:{kind}});
    if(error||!data?.authorization_url){notify(data?.error||error?.message||'Could not start checkout. No access was granted.',true);if(button)button.disabled=false;return;}
    location.href=data.authorization_url;
  }
  async function startInstallment(button){
    const value=Number($('standardInstallmentAmount').value);
    if(!Number.isFinite(value)||value<=0){notify('Enter an amount greater than zero.',true);return;}
    const body={amount_kobo:Math.round(value*100)};
    if(button)button.disabled=true;
    const {data,error}=await sb.functions.invoke('start-installment',{body});
    if(error||!data?.authorization_url){notify(data?.error||error?.message||'Could not start installment. No access was granted.',true);if(button)button.disabled=false;return;}
    location.href=data.authorization_url;
  }
  async function verifyReference(ref){ if(!user){notify('Sign in first, using the email from checkout.',true);return;} const {data,error}=await sb.functions.invoke('verify-paystack-return',{body:{reference:ref}}); if(error){notify(error.message||'Could not verify payment. Try again.',true);return;} if(data?.ok){notify(data.result?.applied?'Payment verified; membership updated.':'Payment was verified; '+(data.result?.reason||'please check with support')+'.',!data.result?.applied); await loadProfile(); switchPane('payments');}else notify('The payment could not be applied yet.',true); }
  function showAuthState(id){['authForms','confirmPanel','resetPanel','recoveryPanel'].forEach(key=>$(key).classList.toggle('hidden',key!==id));}
  function setAuthMode(mode){
    authMode=mode;const signup=mode==='signup';
    $('modeLogin').classList.toggle('is-active',!signup);$('modeSignup').classList.toggle('is-active',signup);
    $('modeLogin').setAttribute('aria-selected',String(!signup));$('modeSignup').setAttribute('aria-selected',String(signup));
    $('authTitle').textContent=signup?'Create your FOUNDRR account':'Welcome back';
    $('authSubtitle').textContent=signup?'Set up your account to enter the FOUNDRR member room.':'Sign in with the email connected to your FOUNDRR membership.';
    $('signupFields').classList.toggle('hidden',!signup);$('displayName').required=signup;$('whatsappNumber').required=signup;
    $('password').autocomplete=signup?'new-password':'current-password';$('passwordHint').textContent=signup?'Use at least 8 characters.':'Use your FOUNDRR account password.';
    $('forgotPassword').classList.toggle('hidden',signup);$('login').classList.toggle('hidden',signup);$('signup').classList.toggle('hidden',!signup);
    $('authMsg').classList.add('hidden');showAuthState('authForms');
  }
  function validateAuthFields(isSignup=false){
    const fields=[$('email'),$('password')];if(isSignup)fields.push($('displayName'),$('whatsappNumber'));
    for(const field of fields){if(!field.checkValidity()){field.reportValidity();field.focus();return false;}}
    if(isSignup){const digits=$('whatsappNumber').value.replace(/\D/g,'');if(digits.length<7||digits.length>15||!(/^(?:\+|00)/.test($('whatsappNumber').value.trim())||/^\d{11,15}$/.test(digits))){$('whatsappNumber').setCustomValidity('Enter a valid phone number with country code (7–15 digits).');$('whatsappNumber').reportValidity();$('whatsappNumber').focus();$('whatsappNumber').setCustomValidity('');return false;}}
    return true;
  }
  function showConfirm(email){$('confirmEmail').textContent=email;$('confirmCopy').textContent='We sent a confirmation link to this address. Open it to confirm your account, then return here to sign in.';$('confirmMsg').classList.add('hidden');$('resendHint').textContent='If you don’t see it, check Spam or Junk.';showAuthState('confirmPanel');}
  function startResendCooldown(){let remaining=60;const button=$('resendConfirm');button.disabled=true;button.textContent=`Resend in ${remaining}s`;$('resendHint').textContent='You can request another confirmation email when the timer finishes.';if(resendTimer)clearInterval(resendTimer);resendTimer=setInterval(()=>{remaining--;if(remaining<=0){clearInterval(resendTimer);resendTimer=null;button.disabled=false;button.textContent='Resend confirmation';$('resendHint').textContent='If you don’t see it, check Spam or Junk.';}else button.textContent=`Resend in ${remaining}s`;},1000);}
  async function signIn(){if(!validateAuthFields())return;const {data,error}=await sb.auth.signInWithPassword({email:$('email').value.trim(),password:$('password').value});if(error)authMessage('We couldn’t sign you in with those details. Check your email and password, then try again.',true);else{authMessage('Signed in successfully.');await setUser(data.user);}}
  async function signUp(){
    if(!validateAuthFields(true))return;
    const email=$('email').value.trim(),password=$('password').value,name=$('displayName').value.trim();
    const whatsapp=$('whatsappNumber').value.trim(),whatsappConsent=$('whatsappConsent').checked;
    const {data,error}=await sb.auth.signUp({email,password,options:{emailRedirectTo:`${window.location.origin}/dashboard.html`,data:{display_name:name,whatsapp_number:whatsapp,whatsapp_contact_opt_in:whatsappConsent}}});
    if(error){authMessage(error.message||'We couldn’t create your account. Please check your details and try again.',true);return;}
    if(data.session&&data.user){authMessage('Account created. You are signed in.');await setUser(data.user);}
    else showConfirm(email);
  }
  async function resendConfirmation(){const email=$('confirmEmail').textContent.trim();if(!email)return;const {error}=await sb.auth.resend({type:'signup',email,options:{emailRedirectTo:`${window.location.origin}/dashboard.html`}});if(error){$('confirmMsg').textContent='We couldn’t resend the confirmation email just now. Please wait a moment and try again.';$('confirmMsg').className='notice bad';}else{$('confirmMsg').textContent='A new confirmation email has been requested. Check your inbox and Spam or Junk.';$('confirmMsg').className='notice good';startResendCooldown();}}
  async function sendPasswordReset(){const email=$('resetEmail').value.trim();if(!$('resetEmail').checkValidity()){$('resetEmail').reportValidity();return;}const {error}=await sb.auth.resetPasswordForEmail(email,{redirectTo:`${window.location.origin}/dashboard.html`});const msg=$('resetMsg');if(error){msg.textContent='We couldn’t send a reset link just now. Check the address and try again.';msg.className='notice bad';}else{msg.textContent='If an account exists for that email, a password-reset link is on its way. Check your inbox and Spam or Junk.';msg.className='notice good';}}
  async function saveNewPassword(){const field=$('newPassword');if(!field.checkValidity()){field.reportValidity();return;}const {data,error}=await sb.auth.updateUser({password:field.value});const msg=$('recoveryMsg');if(error){msg.textContent='We couldn’t update your password. The reset link may have expired; request a new one and try again.';msg.className='notice bad';return;}msg.textContent='Your password has been updated. Opening your member room…';msg.className='notice good';recoveryPending=false;if(data?.user)await setUser(data.user);}
  async function adminGuard(){if(profile?.role!=='admin')throw new Error('Admin permission required.');}
  async function loadAdmin(){try{await adminGuard();await Promise.all([loadAdminSummary(),loadAdminContent(),loadProducts(),loadMembersPayments()]);}catch(e){notify(e.message,true);}}
  async function loadAdminSummary(){const [u,p,c]=await Promise.all([sb.from('profiles').select('id',{count:'exact',head:true}),sb.from('membership_payments').select('amount_kobo,status,access_applied'),sb.from('content_items').select('id',{count:'exact',head:true}).eq('is_published',true)]);if(u.error||p.error||c.error){$('adminSummary').innerHTML='<div class="notice bad">Admin data unavailable. Check profile role and table policies.</div>';return;}const applied=p.data.filter(x=>x.status==='success'&&x.access_applied);const revenue=applied.reduce((s,x)=>s+Number(x.amount_kobo),0);const needsReview=p.data.filter(x=>x.status==='success'&&!x.access_applied).length;$('adminSummary').innerHTML=`<div class="stat"><span>Members</span><b>${u.count||0}</b></div><div class="stat"><span>Applied payments</span><b>${applied.length}</b></div><div class="stat"><span>Applied receipts</span><b>${formatNaira(revenue)}</b></div><div class="stat"><span>Needs review</span><b>${needsReview}</b></div><div class="stat"><span>Published content</span><b>${c.count||0}</b></div>`;}
  async function loadAdminContent(){const {data,error}=await sb.from('content_items').select('*').order('created_at',{ascending:false});const box=$('adminContentList');if(error){box.textContent=error.message;return;}box.innerHTML='<h3>Published and draft content</h3>'+((data||[]).map(x=>`<article class="item row"><div><b>${esc(x.title)}</b><div class="hint">${esc(x.content_type)} · ${esc(x.minimum_tier)} · ${x.is_published?'Published':'Draft'}</div></div><div class="actions"><button class="btn ghost small" data-edit="${esc(x.id)}">Edit</button><button class="btn ghost small" data-toggle="${esc(x.id)}" data-pub="${x.is_published}">${x.is_published?'Unpublish':'Publish'}</button><button class="btn danger small" data-delete="${esc(x.id)}">Delete</button></div></article>`).join('')||'<p class="muted">No content created yet.</p>');box.querySelectorAll('[data-edit]').forEach(b=>b.onclick=()=>editContent(b.dataset.edit,data));box.querySelectorAll('[data-toggle]').forEach(b=>b.onclick=async()=>{const {error}=await sb.from('content_items').update({is_published:b.dataset.pub!=='true',published_at:b.dataset.pub==='true'?null:new Date().toISOString()}).eq('id',b.dataset.toggle);if(error)notify(error.message,true);else loadAdminContent();});box.querySelectorAll('[data-delete]').forEach(b=>b.onclick=async()=>{if(!confirm('Delete this content entry?'))return;const {error}=await sb.from('content_items').delete().eq('id',b.dataset.delete);if(error)notify(error.message,true);else loadAdminContent();});}
  function editContent(id,data){const x=data.find(y=>y.id===id);$('contentId').value=x.id;$('contentType').value=x.content_type;$('minimumTier').value=x.minimum_tier;$('contentTitle').value=x.title;$('contentSlug').value=x.slug;$('contentExcerpt').value=x.excerpt;$('contentBody').value=x.body_markdown;$('isPublished').checked=x.is_published;$('currentPdf').textContent=x.storage_path?`Existing PDF: ${x.storage_path}`:'';toggleContentFields();$('contentForm').scrollIntoView({behavior:'smooth'});}
  function toggleContentFields(){const pdf=$('contentType').value==='pdf';$('pdfField').classList.toggle('hidden',!pdf);$('blogBodyField').classList.toggle('hidden',pdf);}
  async function saveContent(ev){ev.preventDefault();try{await adminGuard();const type=$('contentType').value,id=$('contentId').value;let storagePath=null;if(type==='pdf'){const file=$('pdfFile').files[0];if(file){if(file.type!=='application/pdf')throw new Error('Choose a PDF file.');storagePath=`library/${crypto.randomUUID()}-${file.name.replace(/[^a-zA-Z0-9._-]/g,'_')}`;const {error}=await sb.storage.from('foundrr-content').upload(storagePath,file,{contentType:'application/pdf',upsert:false});if(error)throw error;}else if(id){const {data}=await sb.from('content_items').select('storage_path').eq('id',id).single();storagePath=data?.storage_path;}if(!storagePath)throw new Error('Select a PDF file before saving.');}
      const payload={content_type:type,minimum_tier:$('minimumTier').value,title:$('contentTitle').value.trim(),slug:slugify($('contentSlug').value),excerpt:$('contentExcerpt').value.trim(),body_markdown:type==='blog'?$('contentBody').value:'',storage_path:storagePath,is_published:$('isPublished').checked,published_at:$('isPublished').checked?new Date().toISOString():null,created_by:user.id};
      const q=id?sb.from('content_items').update(payload).eq('id',id):sb.from('content_items').insert(payload);const {error}=await q;if(error)throw error;$('contentForm').reset();$('contentId').value='';$('currentPdf').textContent='';toggleContentFields();notify('Content saved.');await loadAdminContent();}catch(e){notify(e.message||'Could not save content.',true);}}
  async function loadProducts(){const {data,error}=await sb.from('vault_products').select('*').order('display_order');const box=$('productList');if(error){box.textContent=error.message;return;}box.innerHTML=(data||[]).map(p=>`<details class="item"><summary><b>${esc(p.title)}</b> <small class="hint">${esc(p.category)} · order ${p.display_order} · ${p.is_active?'active':'hidden'}</small></summary><div class="fields" style="margin-top:12px"><div class="field"><label>Title</label><input data-f="title" value="${esc(p.title)}"></div><div class="field"><label>Category</label><input data-f="category" value="${esc(p.category)}"></div><div class="field full"><label>Description</label><textarea data-f="description">${esc(p.description)}</textarea></div><div class="field full"><label>Destination URL</label><input data-f="destination_url" value="${esc(p.destination_url)}"></div><div class="field"><label>Display order</label><input data-f="display_order" type="number" value="${p.display_order}"></div><div class="field"><label><input data-f="is_active" type="checkbox" ${p.is_active?'checked':''} style="width:auto"> Visible in member vault</label></div></div><div class="actions"><button class="btn small" data-save-product="${esc(p.id)}">Save changes</button></div></details>`).join('')||'<p>No vault products found.</p>';box.querySelectorAll('[data-save-product]').forEach(b=>b.onclick=async()=>{const det=b.closest('details'),data={};det.querySelectorAll('[data-f]').forEach(i=>data[i.dataset.f]=i.type==='checkbox'?i.checked:i.type==='number'?Number(i.value):i.value.trim());const {error}=await sb.from('vault_products').update(data).eq('id',b.dataset.saveProduct);if(error)notify(error.message,true);else notify('Vault entry updated.');});}
  async function loadMembersPayments(){const [members,payments]=await Promise.all([sb.from('profiles').select('id,email,display_name,whatsapp_number,whatsapp_contact_opt_in,role,access_tier,plan_code,installments_paid,created_at').order('created_at',{ascending:false}),sb.from('membership_payments').select('payer_email,provider_reference,payment_kind,amount_kobo,installment_number,status,access_applied,application_note,verified_at,created_at').order('created_at',{ascending:false}).limit(200)]);const mbox=$('membersTable'),pbox=$('adminPayments');if(members.error){mbox.innerHTML=`<div class="notice bad">${esc(members.error.message)}</div>`;}else{const rows=members.data||[];mbox.innerHTML=`<table><thead><tr><th>Member</th><th>Email</th><th>Phone / WhatsApp</th><th>WhatsApp opt-in</th><th>Role</th><th>Tier</th><th>Plan</th><th>Partial payments</th><th>Joined</th></tr></thead><tbody>${rows.map(m=>`<tr><td>${esc(m.display_name||'—')}</td><td>${esc(m.email)}</td><td>${esc(m.whatsapp_number||'—')}</td><td>${m.whatsapp_contact_opt_in?'Yes':'No'}</td><td>${esc(m.role)}</td><td><span class="pill">${esc(m.access_tier)}</span></td><td>${esc(m.plan_code)}</td><td>${m.installments_paid}</td><td>${new Date(m.created_at).toLocaleDateString('en-NG')}</td></tr>`).join('')}</tbody></table>`;}
    if(payments.error){pbox.innerHTML=`<div class="notice bad">${esc(payments.error.message)}</div>`;}else pbox.innerHTML=`<table><thead><tr><th>Email</th><th>Reference</th><th>Kind</th><th>Amount</th><th>Installment</th><th>Status</th><th>Access applied</th><th>Note</th><th>Created</th><th>Verified</th></tr></thead><tbody>${(payments.data||[]).map(p=>`<tr><td>${esc(p.payer_email)}</td><td>${esc(p.provider_reference)}</td><td>${esc(p.payment_kind)}</td><td>${formatNaira(p.amount_kobo)}</td><td>${p.installment_number||'—'}</td><td>${esc(p.status)}</td><td>${p.access_applied?'Yes':'No'}</td><td>${esc(p.application_note||'—')}</td><td>${new Date(p.created_at).toLocaleString('en-NG')}</td><td>${p.verified_at?new Date(p.verified_at).toLocaleString('en-NG'):'—'}</td></tr>`).join('')}</tbody></table>`;
  }
  $('login').onclick=signIn;$('signup').onclick=signUp;$('modeLogin').onclick=()=>setAuthMode('login');$('modeSignup').onclick=()=>setAuthMode('signup');$('togglePassword').onclick=()=>{const input=$('password'),visible=input.type==='password';input.type=visible?'text':'password';$('togglePassword').textContent=visible?'Hide':'Show';$('togglePassword').setAttribute('aria-label',visible?'Hide password':'Show password');$('togglePassword').setAttribute('aria-pressed',String(visible));};$('toggleNewPassword').onclick=()=>{const input=$('newPassword'),visible=input.type==='password';input.type=visible?'text':'password';$('toggleNewPassword').textContent=visible?'Hide':'Show';$('toggleNewPassword').setAttribute('aria-label',visible?'Hide new password':'Show new password');$('toggleNewPassword').setAttribute('aria-pressed',String(visible));};$('forgotPassword').onclick=()=>{$('resetEmail').value=$('email').value.trim();$('resetMsg').classList.add('hidden');showAuthState('resetPanel');$('resetEmail').focus();};$('backFromReset').onclick=()=>setAuthMode('login');$('sendReset').onclick=sendPasswordReset;$('saveNewPassword').onclick=saveNewPassword;$('resendConfirm').onclick=resendConfirmation;$('confirmToSignIn').onclick=()=>{ $('email').value=$('confirmEmail').textContent.trim();setAuthMode('login');$('password').focus();};$('correctEmail').onclick=()=>{setAuthMode('signup');$('email').focus();};$('newPassword').addEventListener('keydown',e=>{if(e.key==='Enter'){e.preventDefault();saveNewPassword();}});document.querySelectorAll('#email,#password,#displayName,#whatsappNumber').forEach(input=>input.addEventListener('keydown',e=>{if(e.key==='Enter'){e.preventDefault();authMode==='signup'?signUp():signIn();}}));$('resetEmail').addEventListener('keydown',e=>{if(e.key==='Enter'){e.preventDefault();sendPasswordReset();}});$('whatsappNumber').addEventListener('input',()=>$('whatsappNumber').setCustomValidity(''));$('signout').onclick=async()=>{await sb.auth.signOut();resetUI();};$('verifyRef').onclick=()=>verifyReference($('reference').value.trim());$('startInstallment').onclick=()=>startInstallment($('startInstallment'));$('useSuggestedInstallment').onclick=()=>{if(suggestedInstallmentKobo>0)$('standardInstallmentAmount').value=(suggestedInstallmentKobo/100).toFixed(2);};document.querySelectorAll('[data-checkout]').forEach(b=>b.onclick=()=>startMembershipCheckout(b.dataset.checkout,b));$('refreshContent').onclick=loadContent;$('refreshAdmin').onclick=loadAdmin;$('contentType').onchange=toggleContentFields;$('contentTitle').oninput=()=>{if(!$('contentSlug').dataset.edited)$('contentSlug').value=slugify($('contentTitle').value);};$('contentSlug').oninput=()=>{$('contentSlug').dataset.edited='true';};$('contentForm').onsubmit=saveContent;$('clearContent').onclick=()=>{$('contentForm').reset();$('contentId').value='';$('currentPdf').textContent='';toggleContentFields();};
  document.querySelectorAll('.nav').forEach(b=>b.onclick=()=>switchPane(b.dataset.pane));document.addEventListener('click',async e=>{const g=e.target.closest('[data-go]');if(g)switchPane(g.dataset.go);const copy=e.target.closest('[data-copy-link]');if(copy){if(await copyLink(copy.dataset.copyLink))notify('Link copied to clipboard.');else notify('Could not copy this link. Try a different browser or copy it manually.',true);}});
  setAuthMode('login');
  init();
})();
