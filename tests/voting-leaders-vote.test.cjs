// Recruiting Leads and Interviewers vote by default in new clubs; existing clubs change only when an owner presses
// "Let leaders vote" in voting setup, and setup step 2 says who can and can't vote. (Native SQL and concurrency:
// tests/voting-leaders-native.test.cjs.)
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),{harness}=require('./helpers/demo-harness.cjs')
const h=harness(),{onboardingRolePermissions,canGrantOnboardingRole}=h.load('lib/club-onboarding.ts'),e=h.load('lib/voting-electorate.ts')
const voter=p=>p.includes('applications.review')&&p.includes('decisions.vote')&&p.includes('applicants.identify')

test("a new club's role templates: owners, admins, Recruiting Leads and Interviewers can vote; members can't",()=>{
 assert.ok(onboardingRolePermissions.RECRUITING_ADMIN.includes('decisions.vote'))
 assert.ok(onboardingRolePermissions.INTERVIEWER.includes('decisions.vote'))
 for(const role of ['ADMIN','RECRUITING_ADMIN','INTERVIEWER'])assert.ok(voter(onboardingRolePermissions[role]),role)
 assert.deepEqual(onboardingRolePermissions.MEMBER,[])
 // Nothing else in the templates moved: Interviewers still can't start, manage or finish voting.
 assert.deepEqual(onboardingRolePermissions.INTERVIEWER,['applications.review','applicants.identify','decisions.vote'])
 assert.ok(!onboardingRolePermissions.RECRUITING_ADMIN.includes('decisions.start'))
 // An admin (every permission) can still grant both roles.
 assert.equal(canGrantOnboardingRole({permissions:onboardingRolePermissions.ADMIN,isOwner:false,status:'ACTIVE'},'INTERVIEWER'),true)
 assert.deepEqual([...e.leaderVotingRoles],['RECRUITING_ADMIN','INTERVIEWER'])
})

test('who can vote, by role: counts only, with the reason a role cannot',()=>{
 const old={RECRUITING_ADMIN:['applications.review','applicants.identify','decisions.manage'],INTERVIEWER:['applications.review','applicants.identify']}
 const members=[{isOwner:true,status:'ACTIVE',permissions:[]},{accessRole:'RECRUITING_ADMIN',status:'ACTIVE',permissions:old.RECRUITING_ADMIN},{accessRole:'INTERVIEWER',status:'ACTIVE',permissions:old.INTERVIEWER},{accessRole:'INTERVIEWER',status:'ACTIVE',permissions:old.INTERVIEWER},{accessRole:'INTERVIEWER',status:'ACTIVE',permissions:['applications.review','decisions.vote']},{accessRole:'MEMBER',status:'ACTIVE',permissions:[]}]
 const rows=e.voterBreakdown(members,false)
 assert.deepEqual(rows.map(r=>[r.role,r.count,r.canVote,r.reason??null]),[['OWNER',1,true,null],['RECRUITING_ADMIN',1,false,'VOTING_OFF'],['INTERVIEWER',2,false,'VOTING_OFF'],['INTERVIEWER',1,false,'NO_NAMES'],['MEMBER',1,false,'NO_REVIEW']])
 assert.deepEqual(rows.map(e.voterRowLine),['1 Owner can vote.','1 Recruiting Lead can’t vote: voting is off for this role.','2 Interviewers can’t vote: voting is off for this role.','1 Interviewer can’t vote: this round shows applicant names, and this role can’t see them.','1 Member can’t vote: this role doesn’t review applications.'])
 // In an anonymous round, names access doesn't matter.
 assert.deepEqual(e.voterBreakdown(members,true).filter(r=>r.canVote).map(r=>[r.role,r.count]),[['OWNER',1],['INTERVIEWER',1]])
 assert.equal(e.leadersWithoutVoting(members),3)
 assert.equal(e.leadersWithoutVoting([{isOwner:true,accessRole:'RECRUITING_ADMIN',permissions:[]},{accessRole:'MEMBER',permissions:[]}]),0,'owners and members are not counted')
 // The same rule as a joinable voter: the "can vote" total matches what the server counts.
 const joinable=members.filter(m=>e.voterReason(m,false)===null).length
 assert.equal(rows.filter(r=>r.canVote).reduce((n,r)=>n+r.count,0),joinable)
})

test('setup step 2 lists who can vote and offers owners one press; the action is owner-only and adds only voting',()=>{
 const setup=fs.readFileSync('components/live-voting/room-setup.tsx','utf8'),panel=fs.readFileSync('components/live-voting/setup-voters.tsx','utf8'),action=fs.readFileSync('actions/voting-room-setup.ts','utf8')
 assert.doesNotMatch(setup,/Any current member who scans the join QR can vote/)
 assert.match(setup,/<SetupRow title="Voters" why="Members whose role can vote, with the join QR\.">\s*<SetupVotersPanel data=\{data\} onLetLeadersVote=\{letLeaders\}\/>/)
 assert.match(setup,/· \{pluralize\(data\.joinableVoterCount,"member"\)\} can vote ·/)
 // The refreshed counts land only on the cycle and round they were read for.
 assert.match(setup,/const latestScope=useRef\(loadScope\);latestScope\.current=loadScope;/)
 assert.match(setup,/if\(latestScope\.current===scope\)setData\(old=>old&&latestScope\.current===scope\?/)
 assert.match(panel,/<strong>\{pluralize\(data\.joinableVoterCount, "member"\)\}<\/strong> can join with the join QR and vote, including people who arrive late\./)
 assert.match(panel,/aria-label="Who can vote">\{data\.voterRoles\.map\(r => <li [^>]*>\{voterRowLine\(r\)\}<\/li>\)\}/)
 assert.match(panel,/data\.canLetLeadersVote\s*\?\s*<div className="vr-setup-leaders">[^]*?>\{busy \? "Turning on…" : "Let leaders vote"\}<\/Button>/)
 assert.match(panel,/: <p className="vr-setup-help">An owner can turn on voting for \{leaders\} here\.<\/p>/)
 // Server: owner only, current non-owner Recruiting Leads and Interviewers without voting, one permission pushed, audited.
 const fn=action.slice(action.indexOf('export async function letLeadersVote'))
 assert.match(fn,/if\(m\.isOwner!==true\|\|m\.handOverOnly\)throw Error\("Only an owner can turn on voting for leaders\."\)/)
 assert.match(fn,/where:\{clubId:d\.clubId,\.\.\.activeMemberWhere,isOwner:false,accessRole:\{in:\[\.\.\.leaderVotingRoles\]\},NOT:\{permissions:\{has:"decisions\.vote"\}\}\}/)
 assert.match(fn,/data:\{permissions:\{push:"decisions\.vote"\}\}/)
 assert.match(fn,/action:"club\.voting\.leaders_enabled"/)
 assert.doesNotMatch(fn,/accessRole:\s*"|permissions:\s*\[/,'no role or permission list is replaced')
 assert.match(action,/canLetLeadersVote=m\.isOwner===true&&!m\.handOverOnly&&leadersCantVote>0/)
})

test('Demo: the owner turns on voting for Demo leaders, once',async()=>{
 const d=harness(),{demoStore}=d.load('lib/demo/store.ts');demoStore.start()
 let leaderId
 demoStore.mutate(s=>{s.perspective={role:'leader',clubId:s.clubs[0].id};const ms=s.memberships.filter(m=>m.clubId===s.clubs[0].id);ms[1].accessRole='INTERVIEWER';ms[1].permissions=['applications.review','applicants.identify'];ms[2].accessRole='MEMBER';ms[2].permissions=['applications.review','applicants.identify'];leaderId=ms[1].id})
 const api=d.load('lib/demo/voting-room.ts'),clubId=demoStore.get().clubs[0].id,roundId=demoStore.get().clubs[0].rounds[0].id
 const before=await api.getSetup({clubId,roundId,cycleId:clubId})
 assert.equal(before.leadersCantVote,1);assert.equal(before.canLetLeadersVote,true,'the Demo leader is the owner')
 assert.deepEqual(await api.letLeadersVote({clubId}),{updated:1})
 assert.ok(demoStore.get().memberships.find(m=>m.id===leaderId).permissions.includes('decisions.vote'))
 assert.ok(!demoStore.get().memberships.find(m=>m.clubId===clubId&&m.accessRole==='MEMBER').permissions.includes('decisions.vote'),'members are not leaders')
 const after=await api.getSetup({clubId,roundId,cycleId:clubId});assert.equal(after.leadersCantVote,0);assert.equal(after.canLetLeadersVote,false);assert.equal(after.joinableVoterCount,before.joinableVoterCount+1)
 assert.deepEqual(await api.letLeadersVote({clubId}),{updated:0},'a second press changes nothing')
})
