const {refused}=require('./helpers/action-result.cjs');
const { termsAnswer } = require('./helpers/terms-answer.cjs')
const { satisfyAvailabilityRequirement } = require('./helpers/availability-requirement-fixture.cjs')
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {PrismaClient}=require('@prisma/client');
const {createClient}=require('@supabase/supabase-js');
const {Actor,totp,readConfig,confirmationMessage,randomUUID,assertProfileCompletionRedirect}=require('./helpers/onboarding-e2e.cjs');
const configFile=process.env.OUTCLASS_ONBOARDING_E2E_CONFIG;

test('complete onboarding over real Next HTTP, Supabase Auth/MFA, PostgreSQL and captured SMTP',{skip:!configFile,timeout:180000},async t=>{
 const config=readConfig(configFile),db=new PrismaClient({datasourceUrl:config.status.DB_URL});t.after(()=>db.$disconnect());
 const admin=new Actor(config);await admin.signIn(config.admin.email,config.admin.password);
 // Use the protected application flow: provider MFA alone is not an Admin elevation.
 const elevate=body=>admin.request('/api/platform/elevation',{method:'POST',headers:{origin:config.appUrl,'Content-Type':'application/json'},body:JSON.stringify(body)});
 const passwordStep=await elevate({action:'password',password:config.admin.password});assert.equal(passwordStep.status,200,await passwordStep.text());
 const mfaStep=await elevate({action:'verify',code:totp(config.admin.totpSecret)});assert.equal(mfaStep.status,200,await mfaStep.text());
 const suffix=randomUUID().replaceAll('-','').slice(0,8),name=`Madison Investment Fund E2E ${suffix}`;
 const ids={president:`pres${suffix}`,existing:`sarah${suffix}`,newStudent:`michael${suffix}`,dismissed:`dismiss${suffix}`,incremental:`later${suffix}`};
 const president=new Actor(config),existing=new Actor(config),newStudent=new Actor(config),dismissed=new Actor(config);
 const call=(actor,file,name,...args)=>actor.action('actions/'+file+'.ts',name,args);
 let clubId,ownerInvitation,preview,importResult,memberInvitation;
 const complete=new Set();async function scenario(title,fn){await t.test(title,async()=>{await fn();complete.add(title);});assert.ok(complete.has(title),`Stop dependent scenarios after ${title} failed`);}
 async function assertEntryRedirect(actor,route,target){
  const response=await actor.request(route),body=await response.text();
  if(response.status===307){assert.equal(response.headers.get('location'),target);return;}
  assert.equal(response.status,200);
  assert.ok(body.includes('id="__next-page-redirect"'),`${route} must redirect`);
  assert.ok(body.includes(`url=${target.replaceAll('&','&amp;')}`),`Expected ${target}`);
 }
 await scenario('Public authentication — shared CTAs, signup, normal login and isolated administration',async()=>{
  const visitor=new Actor(config);
  for(const route of ['/','/about','/uva','/request-school']){
   const response=await visitor.request(route);assert.equal(response.status,200);
   const html=await response.text();
   assert.match(html,/<a[^>]+href="\/signup"[^>]*>Get Started<\/a>/);
   assert.match(html,/<a[^>]+href="\/login"[^>]*>Sign in<\/a>/);
   assert.ok(!/<a[^>]+href="\/platform/.test(html));
  }
  const signup=await visitor.request('/signup'),signupHtml=await signup.text();assert.equal(signup.status,200);
  assert.ok(signupHtml.includes('aria-labelledby="signup-title"')&&/<h1 id="signup-title"[^>]*>Create your profile<\/h1>/.test(signupHtml));
  assert.match(signupHtml,/<h2[^>]*>Your account<\/h2>/);
  assert.match(signupHtml,/autocomplete="new-password"/i);
  assert.ok(!signupHtml.includes('oc-login-uva')&&!signupHtml.includes('Continue with UVA'));
  const login=await visitor.request('/login'),loginHtml=await login.text();assert.equal(login.status,200);assert.ok(loginHtml.includes('Welcome back'));
  assert.ok(!loginHtml.includes('oc-login-uva')&&!loginHtml.includes('Continue with UVA'));
  assert.match(loginHtml,/autocomplete="current-password"/i);
  await assertEntryRedirect(visitor,'/?signup=student&next=%2Finvitations%2Fpublic-test','/signup?next=%2Finvitations%2Fpublic-test');
  const platform=await visitor.request('/platform/login');assert.equal(platform.status,200);assert.ok((await platform.text()).includes('Sign in before entering Admin'));
 });
 await scenario('Microsoft disabled — direct OAuth requests rejected and elevated administrator session preserved',async()=>{
  for(const actor of [new Actor(config),admin]){
   for(const route of ['/auth/microsoft','/auth/microsoft?enabled=true&next=%2Fsignup','/auth/callback?provider=azure&code=disabled-test']){
    const response=await actor.request(route);assert.equal(response.status,403);
    assert.equal(response.headers.get('location'),null);
    assert.match((await response.json()).error,/Use email sign-in/);
   }
  }
  const schools=await call(admin,'platform-organization-onboarding','getOrganizationOnboardingSchools');
  assert.ok(schools.length>0);
 });
 await scenario('OTP — unconfirmed signup, resend, wrong/consumed token rejection, session and repeat login',async()=>{
  const actor=new Actor(config),email=`otp${suffix}@virginia.edu`,password='Local-otp-only!2026';
  const created=await actor.action('actions/onboarding.ts','registerStudent',[{firstName:'OTP',lastName:'Test',email,password},undefined,termsAnswer]);
  assert.equal(created.authenticated,false);assert.ok(!created.error,created.error);
  const authAdmin=createClient(config.status.API_URL,config.status.SECRET_KEY||config.status.SERVICE_ROLE_KEY,{auth:{persistSession:false,autoRefreshToken:false}});
  const before=await authAdmin.auth.admin.listUsers();assert.equal(before.error,null);
  const pending=before.data.users.find(user=>user.email===email);assert.ok(pending);assert.ok(!pending.email_confirmed_at);
  assert.equal((await actor.client.auth.getSession()).data.session,null);
  assert.ok((await actor.client.auth.signInWithPassword({email,password})).error);
  const first=await confirmationMessage(config,email);assert.ok(/\b\d{6}\b/.test(first.Text));assert.ok(!first.HTML.includes('/auth/v1/verify'));
  const code=first.Text.match(/\b(\d{6})\b/)[1],wrong=code==='000000'?'000001':'000000';
  assert.ok((await actor.client.auth.verifyOtp({email,token:wrong,type:'email'})).error);
  // Respect the production-length resend cooldown rather than weakening it for the test.
  await new Promise(resolve=>setTimeout(resolve,61000));
  const resent=await actor.client.auth.resend({type:'signup',email});assert.equal(resent.error,null);
  const second=await confirmationMessage(config,email);assert.notEqual(second.ID,first.ID);
  const correct=second.Text.match(/\b(\d{6})\b/)[1];
  const verified=await actor.client.auth.verifyOtp({email,token:correct,type:'email'});assert.equal(verified.error,null);assert.ok(verified.data.session);
  actor.user=verified.data.user;assert.ok(actor.user.email_confirmed_at);
  assert.ok((await actor.client.auth.getUser()).data.user.email_confirmed_at);
  assert.ok((await actor.client.auth.getSession()).data.session);
  assert.ok((await actor.client.auth.verifyOtp({email,token:correct,type:'email'})).error);
  const resume=await actor.request('/signup?next=%2Finvitations%2Fpending');assert.equal(resume.status,200);
  const resumeHtml=await resume.text();assert.ok(resumeHtml.includes('finish your profile'));assert.ok(!/autocomplete="new-password"/i.test(resumeHtml));
  await assertEntryRedirect(actor,'/login?next=%2Finvitations%2Fpending','/signup?next=%2Finvitations%2Fpending');
  await actor.profile('OTP Test',2028);
  await assertEntryRedirect(actor,'/signup','/home');
  await assertEntryRedirect(actor,'/login','/home');
  await assertEntryRedirect(actor,'/signup?next=%2Fplatform','/home');
  await assertEntryRedirect(actor,'/','/home');
  assert.equal((await actor.request('/api/users/me')).status,200);
  await actor.client.auth.signOut();await actor.signIn(email,password);
  assert.equal((await actor.request('/api/users/me')).status,200);
  await actor.client.auth.signOut();
  const login=await actor.client.auth.signInWithOtp({email,options:{shouldCreateUser:false}});assert.equal(login.error,null);
  const loginMessage=await confirmationMessage(config,email,/^\d{6} is your OutClass sign-in code$/);
  const loginCode=loginMessage.Text.match(/\b(\d{6})\b/)[1];
  const loginVerified=await actor.client.auth.verifyOtp({email,token:loginCode,type:'email'});assert.equal(loginVerified.error,null);assert.ok(loginVerified.data.session);
  const absent=await actor.client.auth.signInWithOtp({email:`absent${suffix}@virginia.edu`,options:{shouldCreateUser:false}});assert.ok(absent.error);assert.equal(absent.error.code,'otp_disabled');assert.ok([400,422].includes(absent.error.status),String(absent.error.status));// the sign-in screen maps exactly this to the same notice as a sent code
  const after=await authAdmin.auth.admin.listUsers();assert.ok(!after.data.users.some(user=>user.email===`absent${suffix}@virginia.edu`));
 });
 await scenario('A — superadmin designation → normal verified signup → profile → atomic ownership → club dashboard',async()=>{
  const count=await db.user.count();
  const result=await call(admin,'platform-organization-onboarding','createOrganizationAndInvitePresident',{requestId:randomUUID(),identifierTypeId:'school-uva-computing-id',organizationName:name,presidentName:'John Smith',presidentIdentifier:` ${ids.president.toUpperCase()} `,presidentYear:'2027',reason:'Isolated complete onboarding end-to-end validation'});
  assert.equal(result.ok,true,JSON.stringify(result));assert.equal(result.accountMatch,'NEW');clubId=result.organization.id;ownerInvitation=result.invitation.id;
  assert.equal(await db.user.count(),count);assert.equal(await db.user.count({where:{email:ids.president+'@virginia.edu'}}),0);
  let invitation=await db.clubInvitation.findUniqueOrThrow({where:{id:ownerInvitation}});assert.equal(invitation.requestedRole,'OWNER');assert.equal(invitation.status,'PENDING');assert.equal(invitation.claimedUserId,null);
  await president.signUp('John Smith',ids.president,2027);
  fs.writeFileSync(path.join(path.dirname(configFile),'ui-fixture.json'),JSON.stringify({clubId,ownerInvitation,name,president:president.credentials}),{mode:0o600});
  const pending=await call(president,'club-onboarding','getOrganizationInvitations',true);assert.equal(pending.length,1);assert.equal(pending[0].invitedName,'John Smith');assert.equal(pending[0].invitedYear,'2027');
  // Listing is read-only; the identity is bound by the explicit acceptance below.
  assert.equal((await db.schoolIdentity.findUniqueOrThrow({where:{id:invitation.schoolIdentityId}})).userId,null);
  // Email invitation entry points must guide first-time users through the existing profile wizard.
  assert.equal(await db.studentProfile.count({where:{userId:president.user.id}}),0);
  for(const target of [`/invitations/${ownerInvitation}`,'/settings/organizations']){
   await assertProfileCompletionRedirect(await president.request(target),config.appUrl,target,[name,'Your organization access','Settings → Organizations']);
  }
  await president.profile('John Smith',2027,{availability:false});assert.equal((await db.studentProfile.findUniqueOrThrow({where:{userId:president.user.id}})).computingId,ids.president);
  // Required weekly availability comes right after the profile wizard: workspace pages show that step until it is met.
  const gated=await president.request(`/invitations/${ownerInvitation}`);assert.equal(gated.status,200);const gatedHtml=await gated.text();
  assert.ok(gatedHtml.includes('id="availability-requirement"'),'A new profile is asked for weekly availability before workspace pages');
  assert.ok(!gatedHtml.includes('id="__next-page-redirect"'),'The availability step does not send a completed profile back to onboarding');
  await refused(call(president,'availability','completeAvailabilityRequirement',{noRegularTime:false}),/usually free/);
  assert.equal(await db.userAvailability.count({where:{userId:president.user.id}}),0,'A refused completion writes nothing');
  await call(president,'availability','saveMyAvailability',{revision:0,schedule:{timezone:'America/New_York',weekly:[[[1080,1200]],[],[],[],[],[],[]],weeklySubmitted:true,exceptions:{}}});
  assert.deepEqual(await call(president,'availability','completeAvailabilityRequirement',{noRegularTime:false}),{met:true});
  assert.equal(await db.auditLog.count({where:{actorId:president.user.id,action:'availability.requirement.declare_none'}}),0,'Saved times meet the requirement without a declaration');
  const invitationPage=await president.request(`/invitations/${ownerInvitation}`);
  assert.equal(invitationPage.status,200);
  const invitationHtml=await invitationPage.text();
  assert.ok(!invitationHtml.includes('id="availability-requirement"'),'Saved availability opens the workspace');
  assert.ok(invitationHtml.includes(name)&&invitationHtml.includes('Your organization access'),'Completed profile can access the invitation flow');
  assert.ok(!invitationHtml.includes('id="__next-page-redirect"'),'Completed profile must not redirect away from the invitation');
  await call(president,'club-onboarding','acceptIdentityClubInvitation',ownerInvitation);
  invitation=await db.clubInvitation.findUniqueOrThrow({where:{id:ownerInvitation}});assert.equal(invitation.status,'ACCEPTED');assert.equal(invitation.claimedUserId,president.user.id);assert.ok(invitation.claimedAt);
  assert.equal((await db.schoolIdentity.findUniqueOrThrow({where:{id:invitation.schoolIdentityId}})).userId,president.user.id);
  const membership=await db.clubMember.findUniqueOrThrow({where:{userId_clubId:{userId:president.user.id,clubId}}});assert.equal(membership.isOwner,true);assert.equal(membership.accessRole,'OWNER');assert.equal(membership.status,'ACTIVE');
  await assertEntryRedirect(president,'/login',`/club/${clubId}/workspace`);
  await assertEntryRedirect(president,'/signup',`/club/${clubId}/workspace`);
  const dashboard=await president.request(`/club/${clubId}/workspace`);assert.equal(dashboard.status,200);// Club data is fetched by the client; the checklist action verifies authorized organization data below.
  const checklist=await call(president,'organization-onboarding','getOrganizationSetupChecklist',clubId);assert.equal(checklist.organizationName,name);assert.equal(checklist.steps.find(s=>s.id==='claim').complete,true);
 });
 await scenario('B — roster preview, invalid rows, confirmation, no fake users, durable audit and no automatic email',async()=>{
  await existing.signUp('Sarah Lee',ids.existing,2028);await existing.profile('Sarah Lee',2028);
  const csv=`name,year,computing_id\nJohn Smith,2027,${ids.president}\nSarah Lee,2028,${ids.existing}\nMichael Chen,2029,${ids.newStudent}\nDismiss Student,2028,${ids.dismissed}\nInvalid Student,2099,\nDuplicate Sarah,2028,${ids.existing.toUpperCase()}`;
  const count=await db.user.count(),deliveryCount=await db.invitationDelivery.count();
  preview=await call(president,'roster-import','previewRosterImport',{clubId,requestId:randomUUID(),filename:'members.csv',csv});
  assert.equal(preview.summary.ready,3);assert.equal(preview.summary.invalid,1);assert.equal(preview.summary.duplicates,1);assert.equal(preview.summary.alreadyMember,1);
  assert.equal(await db.clubInvitation.count({where:{clubId,status:'PENDING'}}),0);
  importResult=await call(president,'roster-import','confirmRosterImport',preview.id);assert.equal(importResult.completed,true);assert.equal(importResult.created,3);assert.equal(importResult.invalid,1);assert.equal(importResult.duplicates,1);
  assert.equal(await db.user.count(),count);assert.equal(await db.invitationDelivery.count(),deliveryCount);
  const record=await db.rosterImport.findUniqueOrThrow({where:{id:preview.id},include:{rows:true}});assert.equal(record.uploadedById,president.user.id);assert.equal(record.status,'COMPLETED');assert.equal(record.rowCount,6);assert.equal(record.rows.length,6);
  assert.equal(await db.auditLog.count({where:{targetId:preview.id,action:'club.roster.confirm'}}),1);
  assert.ok(record.rows.filter(r=>r.status==='INVITATION_CREATED').every(r=>r.invitationId));
 });
 await scenario('C — existing account invitation → dashboard request source → accepted membership',async()=>{
  const pending=await call(existing,'club-onboarding','getOrganizationInvitations');assert.equal(pending.length,1);memberInvitation=pending[0].id;assert.equal(pending[0].requestedRole,'MEMBER');
  const profile=await db.studentProfile.findUniqueOrThrow({where:{userId:existing.user.id}});assert.equal(profile.firstName,'Sarah');
  const imported=await db.rosterImportRow.findFirstOrThrow({where:{importId:preview.id,invitationId:memberInvitation}});assert.equal(imported.matchedUserId,existing.user.id);
  await call(existing,'club-onboarding','acceptIdentityClubInvitation',memberInvitation);
  assert.equal((await db.clubMember.findUniqueOrThrow({where:{userId_clubId:{userId:existing.user.id,clubId}}})).accessRole,'MEMBER');
  assert.equal((await call(existing,'club-onboarding','getOrganizationInvitations')).length,0);
 });
 await scenario('D — invitation-only student → normal signup/verification → profile suggestions → join',async()=>{
  assert.equal(await db.user.count({where:{email:ids.newStudent+'@virginia.edu'}}),0);
  await newStudent.signUp('Michael Chen',ids.newStudent,2029);
  const invitations=await call(newStudent,'club-onboarding','getOrganizationInvitations',true);assert.equal(invitations.length,1);assert.equal(invitations[0].invitedName,'Michael Chen');assert.equal(invitations[0].invitedYear,'2029');
  await newStudent.profile('Michael Reviewed',2029);
  await call(newStudent,'club-onboarding','acceptIdentityClubInvitation',invitations[0].id);
  assert.equal((await db.studentProfile.findUniqueOrThrow({where:{userId:newStudent.user.id}})).lastName,'Reviewed');
  assert.equal(await db.clubMember.count({where:{userId:newStudent.user.id,clubId,status:'ACTIVE'}}),1);
 });
 await scenario('E — Not now hides dashboard only; Settings recovery uses the same acceptance',async()=>{
  await dismissed.signUp('Dismiss Student',ids.dismissed,2028);await dismissed.profile('Dismiss Student',2028);
  const [invitation]=await call(dismissed,'club-onboarding','getOrganizationInvitations');assert.ok(invitation);
  await call(dismissed,'club-onboarding','setOrganizationInvitationDismissed',invitation.id,true);
  assert.equal((await call(dismissed,'club-onboarding','getOrganizationInvitations')).length,0);assert.equal((await db.clubInvitation.findUniqueOrThrow({where:{id:invitation.id}})).status,'PENDING');
  const [recovered]=await call(dismissed,'club-onboarding','getOrganizationInvitations',true);assert.equal(recovered.id,invitation.id);
  // Settings → Organizations moved to My Clubs; the old route still gates on the profile, then redirects.
  const settings=await dismissed.request('/settings/organizations');assert.equal((await require('./helpers/onboarding-e2e.cjs').redirectDestination(settings,config.appUrl)).pathname,'/clubs');assert.equal((await dismissed.request('/clubs')).status,200);
  await call(dismissed,'club-onboarding','acceptIdentityClubInvitation',recovered.id);assert.equal(await db.clubMember.count({where:{clubId,userId:dismissed.user.id}}),1);
 });
 await scenario('F — incremental upload preserves all prior members and creates only additive invitations',async()=>{
  const before=await db.clubMember.findMany({where:{clubId},orderBy:{id:'asc'}});
  const next=await call(president,'roster-import','previewRosterImport',{clubId,requestId:randomUUID(),filename:'incremental.csv',csv:`name,year,computing_id\nSarah Lee,2028,${ids.existing}\nLater Student,2029,${ids.incremental}`});
  const result=await call(president,'roster-import','confirmRosterImport',next.id);assert.equal(result.created,1);assert.equal(result.alreadyMember,1);
  assert.deepEqual(await db.clubMember.findMany({where:{clubId},orderBy:{id:'asc'}}),before);
  assert.equal(await db.user.count({where:{email:ids.incremental+'@virginia.edu'}}),0);
 });
 await scenario('G — direct HTTP actions enforce member/admin/recruiter/owner boundaries and Supabase browser isolation',async()=>{
  const sarah=await db.clubMember.findUniqueOrThrow({where:{userId_clubId:{userId:existing.user.id,clubId}}});
  for(const [file,name,args]of [['roster-import','previewRosterImport',[{clubId,requestId:randomUUID(),filename:'attack.csv',csv:'name,computing_id\nVictim,victimabc'}]],['organization-members','changeOrganizationMemberRole',[{clubId,memberId:sarah.id,role:'ADMIN'}]],['invitation-emails','sendRosterInvitations',[preview.id]],['club-workspace','updateClubSettings',[{clubId,name:'Hijacked',tagline:'Valid unauthorized input',description:'Permission check must reject valid input.'}]],['organization-members','getOrganizationMemberManagement',[clubId]]])await assert.rejects(existing.action('actions/'+file+'.ts',name,args));
  await call(president,'organization-members','changeOrganizationMemberRole',{clubId,memberId:sarah.id,role:'RECRUITING_ADMIN'});
  // Workspace readers use their real HTTP boundary rather than a Server Action worker.
  const recruiter=await existing.request('/api/workspace?'+new URLSearchParams({kind:'rounds',args:JSON.stringify([clubId])}));
  assert.equal(recruiter.status,200);assert.ok(Array.isArray((await recruiter.json()).data));
  await refused(call(existing,'roster-import','previewRosterImport',{clubId,requestId:randomUUID(),filename:'attack.csv',csv:'name,computing_id\nVictim,victimabc'}));
  await call(president,'organization-members','changeOrganizationMemberRole',{clubId,memberId:sarah.id,role:'ADMIN'});
  await call(existing,'organization-members','getOrganizationMemberManagement',clubId);
  await refused(call(existing,'organization-members','changeOrganizationMemberRole',{clubId,memberId:sarah.id,role:'OWNER'}));
  await refused(call(existing,'organization-members','transferOrganizationOwnership',{clubId,memberId:sarah.id,confirm:true}));
  await call(president,'organization-members','changeOrganizationMemberRole',{clubId,memberId:sarah.id,role:'MEMBER'});
  const session=await existing.client.auth.getSession();
  for(const table of ['SchoolIdentity','ClubInvitation','ClubMember','RosterImport','RosterImportRow','InvitationDelivery']){
   const response=await fetch(config.status.API_URL+'/rest/v1/'+table+'?select=*',{headers:{apikey:config.status.PUBLISHABLE_KEY,authorization:'Bearer '+session.data.session.access_token}});assert.ok(response.status===401||response.status===403,`${table} browser CRUD denied`);
  }
 });
 await scenario('H — replayed claim/accept/upload/email batch do not duplicate identities, memberships or sends',async()=>{
  const memberCount=await db.clubMember.count({where:{clubId}}),acceptedAudits=await db.auditLog.count({where:{clubId,action:'club.invite.accept'}});
  assert.equal((await call(president,'club-onboarding','acceptIdentityClubInvitation',ownerInvitation)).clubId,clubId);
  assert.equal((await call(existing,'club-onboarding','acceptIdentityClubInvitation',memberInvitation)).clubId,clubId);
  assert.equal(await db.clubMember.count({where:{clubId}}),memberCount);
  assert.equal(await db.auditLog.count({where:{clubId,action:'club.invite.accept'}}),acceptedAudits);
  const replay=await call(president,'roster-import','confirmRosterImport',preview.id);assert.equal(replay.reused,true);assert.equal(replay.created,3);
  const before=await db.clubInvitation.count({where:{clubId}});
  const repeated=await call(president,'roster-import','previewRosterImport',{clubId,requestId:randomUUID(),filename:'repeat.csv',csv:`name,year,computing_id\nLater Student,2029,${ids.incremental}`});
  const repeatedResult=await call(president,'roster-import','confirmRosterImport',repeated.id);assert.equal(repeatedResult.created,0);assert.equal(repeatedResult.alreadyInvited,1);assert.equal(await db.clubInvitation.count({where:{clubId}}),before);
  const record=await db.rosterImport.findFirstOrThrow({where:{clubId,filename:'incremental.csv'}});
  const sends=await Promise.all([call(president,'invitation-emails','sendRosterInvitations',record.id),call(president,'invitation-emails','sendRosterInvitations',record.id)]);assert.equal(sends.reduce((n,s)=>n+s.queued,0),1);
  const deliveries=await Promise.all([call(president,'invitation-emails','deliverOrganizationInvitations',clubId),call(president,'invitation-emails','deliverOrganizationInvitations',clubId)]);
  assert.ok(deliveries.reduce((n,s)=>n+s.sent,0)<=1,'Manual workers must never duplicate delivery; the background worker may already have sent it.');
  let invitation;
  for(let attempt=0;attempt<50;attempt++){
   invitation=await db.clubInvitation.findFirstOrThrow({where:{clubId,email:ids.incremental+'@virginia.edu'}});
   if(invitation.emailSendCount===1)break;
   await new Promise(resolve=>setTimeout(resolve,100));
  }
  assert.equal(invitation.emailSendCount,1);assert.ok(invitation.firstEmailSentAt&&invitation.lastEmailSentAt);
  const attempts=await db.invitationDelivery.findMany({where:{invitationId:invitation.id}});assert.equal(attempts.length,1);assert.equal(attempts[0].status,'SENT');
  await assert.rejects(call(president,'invitation-emails','resendOrganizationInvitation',clubId,invitation.id));
  const mail=await(await fetch(config.status.MAILPIT_URL+'/api/v1/messages?limit=100')).json();assert.equal(mail.messages.filter(m=>m.To.some(to=>to.Address===invitation.email)).length,1);
 });
 await scenario('I — legacy account re-verifies university mailbox through real password recovery before invitation acceptance',async()=>{
  const {createClient}=require('@supabase/supabase-js');
  const provider=createClient(config.status.API_URL,config.status.SECRET_KEY,{auth:{persistSession:false}});
  const identifier='legacy'+suffix,email=identifier+'@virginia.edu',password='Legacy-local-only!123',nextPassword='Recovered-local-only!123';
  const created=await provider.auth.admin.createUser({email,password,email_confirm:true,app_metadata:{email_verification_skipped:true}});assert.equal(created.error,null);
  assert.equal(created.data.user.confirmation_sent_at,undefined);
  await db.user.create({data:{id:created.data.user.id,email}});await satisfyAvailabilityRequirement(db,created.data.user.id);
  const legacy=new Actor(config);await legacy.signIn(email,password);await legacy.profile('Legacy Student',2028);
  const invitation=await call(president,'club-onboarding','createClubIdentityInvitation',{clubId,identifierTypeId:'school-uva-computing-id',identifier,requestedRole:'MEMBER',invitedName:'Legacy Student',invitedYear:'2028'});
  await assert.rejects(call(legacy,'club-onboarding','getOrganizationInvitations',true));
  const session=await legacy.client.auth.getSession();
  await fetch(config.status.API_URL+'/auth/v1/user',{method:'PUT',headers:{apikey:config.status.PUBLISHABLE_KEY,authorization:'Bearer '+session.data.session.access_token,'content-type':'application/json'},body:JSON.stringify({app_metadata:{outclass_verified_email:{method:'password_recovery_v1',userId:created.data.user.id,email,emailConfirmedAt:created.data.user.email_confirmed_at,verifiedAt:new Date().toISOString()}},data:{computing_id:'victim'}})});
  assert.equal((await provider.auth.admin.getUserById(created.data.user.id)).data.user.app_metadata.outclass_verified_email,undefined,'Browser cannot set server identity proof');
  await assert.rejects(call(legacy,'club-onboarding','getOrganizationInvitations',true));
  const recovery=await legacy.request('/api/auth/password-recovery',{method:'POST',headers:{origin:config.appUrl.replace('127.0.0.1','localhost'),'content-type':'application/json'},body:JSON.stringify({action:'request',email})});assert.equal(recovery.status,200);
  let tokenHash;
  for(let attempt=0;attempt<30&&!tokenHash;attempt++){
   const list=await(await fetch(config.status.MAILPIT_URL+'/api/v1/messages?limit=100')).json();
   const found=list.messages.find(m=>m.To.some(to=>to.Address===email)&&/Reset|Recovery/i.test(m.Subject));
   if(found){const message=await(await fetch(config.status.MAILPIT_URL+'/api/v1/message/'+found.ID)).json();tokenHash=(message.HTML+' '+message.Text).match(/(?:[?&]token=|#token_hash=)([a-f0-9]+)/i)?.[1];}
   if(!tokenHash)await new Promise(resolve=>setTimeout(resolve,100));
  }
  assert.ok(tokenHash,'Actual local recovery email must supply the one-use token');
  const result=await legacy.request('/api/auth/password-recovery',{method:'POST',headers:{origin:config.appUrl.replace('127.0.0.1','localhost'),'content-type':'application/json'},body:JSON.stringify({action:'reset',tokenHash,password:nextPassword,confirmation:nextPassword,userId:'attacker',email:'attacker@virginia.edu'})});assert.equal(result.status,200,await result.text());
  const recovered=await provider.auth.admin.getUserById(created.data.user.id);assert.equal(recovered.data.user.app_metadata.outclass_verified_email.email,email);assert.equal(recovered.data.user.app_metadata.email_verification_skipped,true,'Recovery proof must preserve other server metadata');
  await legacy.signIn(email,nextPassword);
  const pending=await call(legacy,'club-onboarding','getOrganizationInvitations',true);assert.ok(pending.some(item=>item.id===invitation.id));
  await call(legacy,'club-onboarding','acceptIdentityClubInvitation',invitation.id);
  assert.equal(await db.clubMember.count({where:{clubId,userId:created.data.user.id,status:'ACTIVE'}}),1);
  assert.equal((await call(legacy,'club-onboarding','acceptIdentityClubInvitation',invitation.id)).clubId,clubId);
  assert.equal(await db.clubMember.count({where:{clubId,userId:created.data.user.id,status:'ACTIVE'}}),1);
 });

 await scenario('J — real MFA recovery requires the email token and owned authenticator, preserves the visitor, and revokes recovered sessions',async()=>{
  const visitorCookies=existing.cookieHeader();
  for(const outcome of ['missing','invalid','valid']){
   const actor=new Actor(config),identifier=`recover${outcome}${suffix}`;
   await actor.signUp('Recovery Student',identifier,2028);await actor.profile('Recovery Student',2028);
   const enrolled=await actor.client.auth.mfa.enroll({factorType:'totp',friendlyName:'Recovery test'});assert.equal(enrolled.error,null);
   const verified=await actor.client.auth.mfa.challengeAndVerify({factorId:enrolled.data.id,code:totp(enrolled.data.totp.secret)});assert.equal(verified.error,null);
   let codeSecret=enrolled.data.totp.secret;
   if(outcome==='valid'){
    const second=await actor.client.auth.mfa.enroll({factorType:'totp',friendlyName:'Second recovery authenticator'});assert.equal(second.error,null);
    const confirmed=await actor.client.auth.mfa.challengeAndVerify({factorId:second.data.id,code:totp(second.data.totp.secret)});assert.equal(confirmed.error,null);
    codeSecret=second.data.totp.secret;
   }
   const request=body=>existing.request('/api/auth/password-recovery',{method:'POST',headers:{origin:config.appUrl.replace('127.0.0.1','localhost'),'content-type':'application/json'},body:JSON.stringify(body)});
   const requested=await request({action:'request',email:actor.credentials.email});assert.equal(requested.status,200);
   const message=await confirmationMessage(config,actor.credentials.email,/Reset|Recovery/i);
   const tokenHash=(message.HTML+' '+message.Text).match(/#token_hash=([a-f0-9]+)/i)?.[1];assert.ok(tokenHash,'Captured recovery email contains a token hash');
   const freshCode=totp(codeSecret);
   const code=outcome==='invalid'?String((Number(freshCode)+1)%1000000).padStart(6,'0'):freshCode;
   const nextPassword='Recovered-MFA-local-only!123';
   const body={action:'reset',tokenHash,password:nextPassword,confirmation:nextPassword,...(outcome==='missing'?{}:{authenticatorCode:code}),userId:existing.user.id,factorId:'foreign-factor'};
   const result=await request(body),responseBody=await result.json();
   assert.equal(result.status,outcome==='valid'?200:400,JSON.stringify(responseBody));
   assert.equal(result.headers.get('set-cookie'),null);assert.equal(existing.cookieHeader(),visitorCookies);
   const visitor=await existing.request('/api/users/me');assert.equal(visitor.status,200);assert.equal((await visitor.json()).id,existing.user.id);
   const replay=await request({...body,authenticatorCode:freshCode});assert.equal(replay.status,400);assert.equal((await replay.json()).needsNewLink,true);
   if(outcome==='valid'){
    const refresh=await actor.client.auth.refreshSession();assert.ok(refresh.error,'Password recovery revokes the previous refresh session');
    const old=await actor.client.auth.signInWithPassword(actor.credentials);assert.ok(old.error,'Old password must fail');
    await actor.signIn(actor.credentials.email,nextPassword);
   }else{
    assert.equal(responseBody.needsNewLink,true);await actor.signIn(actor.credentials.email,actor.credentials.password);
    const changed=await actor.client.auth.signInWithPassword({email:actor.credentials.email,password:nextPassword});assert.ok(changed.error,'Rejected MFA must not change the password');
   }
   const factors=await actor.client.auth.mfa.listFactors();assert.equal(factors.data.totp.filter(f=>f.status==='verified').length,outcome==='valid'?2:1,'Recovery must preserve MFA enrollment');
   assert.equal(await db.platformAdmin.count({where:{userId:actor.user.id}}),0,'Recovery grants no administrator access');
  }
 });

});
