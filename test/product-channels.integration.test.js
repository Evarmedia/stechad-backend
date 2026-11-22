const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const url = process.env.PRODUCT_TEST_DATABASE_URL;
if (!url) test('product revocation HTTP/files/jobs/Socket.IO', { skip: true }, () => {});
else {
  process.env.TENANCY_ENFORCED = 'false'; // Product enforcement independently requires a tenant.
  process.env.PRODUCT_ACCESS_ENFORCED = 'true';
  process.env.JWT_SECRET = 'product-channels'; process.env.JWT_REFRESH_SECRET = 'product-channels-refresh';
  const { Sequelize } = require('sequelize'); const schema = `product_channels_${randomUUID().replaceAll('-', '')}`;
  const db = new Sequelize(url, { schema, logging: false }); db.schema = schema; db.afterDefine((m) => { m.options.schema = schema; });
  const filename = require.resolve('../config/database'); require.cache[filename] = { id: filename, filename, loaded: true, exports: db };
  const signed = []; const storage = require.resolve('@google-cloud/storage'); require.cache[storage] = { id: storage, filename: storage, loaded: true, exports: { Storage: class { bucket() { return { file: (name) => ({ getSignedUrl: async () => { signed.push(name); return ['https://storage.test/' + name]; } }) }; } } } };
  const email = require.resolve('../utils/sendEmail'); require.cache[email] = { id: email, filename: email, loaded: true, exports: async () => {} };
  const m = require('../models'); const events = require('../utils/events'); const { io: connect } = require('socket.io-client');
  let server, io, origin, owner, shared, peer, a, b; const sockets = [];
  const wait = () => new Promise((r) => setTimeout(r, 60));
  const base = (org) => `/api/organizations/${org.organization_id}/products/hr`;
  async function request(org, path, body, method = body ? 'POST' : 'GET', user = owner) {
    const response = await fetch(origin + path, { method, headers: { authorization: `Bearer ${user.token}`, 'x-organization-id': org.organization_id, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, ...await response.json() };
  }
  async function socketFor(org) {
    const socket = connect(origin, { auth: { token: shared.token, organization_id: org.organization_id }, transports: ['websocket'], reconnection: false, forceNew: true }); sockets.push(socket); await once(socket, 'connect'); return socket;
  }
  before(async () => {
    await db.createSchema(schema); await db.sync(); await require('../utils/chatMigration').migrateChatStorage();
    await require('../migrations/20261122100000-managed-auth-sessions').up(db.getQueryInterface(), Sequelize); await require('../migrations/20261122120000-product-access').up(db.getQueryInterface(), Sequelize);
    a = await m.Organization.create({ slug: 'channel-a', name: 'A' }); b = await m.Organization.create({ slug: 'channel-b', name: 'B' });
    owner = await m.User.create({ email: 'owner@channels.test', is_verified: true }); shared = await m.User.create({ email: 'shared@channels.test', is_verified: true }); peer = await m.User.create({ email: 'peer@channels.test', is_verified: true });
    for (const user of [owner, shared, peer]) user.token = (await require('../services/authSessions').createSession(user)).token;
    for (const org of [a,b]) {
      await m.OrganizationMembership.create({ organization_id: org.organization_id, user_id: owner.user_id, membership_role: 'owner' });
      org.member = await m.OrganizationMembership.create({ organization_id: org.organization_id, user_id: shared.user_id });
      org.peer = await m.OrganizationMembership.create({ organization_id: org.organization_id, user_id: peer.user_id });
    }
    const app = require('express')(); app.use(require('express').json()); app.use('/api', require('../routes/productRoutes')); app.use('/api/chat', require('../routes/chatRoutes')); app.use('/api/staff', require('../routes/staffRoutes'));
    app.get('/api/sign', require('../middleware/auth').authenticate, async (req,res,next) => { try { res.json({ url: await require('../config/gcpStorage').getV4ReadSignedUrl(req.query.name) }); } catch(error) { next(error); } });
    app.use((error, req,res,next) => res.status(error.status || 500).json({ message: error.message, code: error.code }));
    server = require('node:http').createServer(app); io = new (require('socket.io').Server)(server); events.setRealtime(io); require('../utils/chatSocket').initializeChatSocket(io); server.listen(0,'127.0.0.1'); await once(server,'listening'); origin = `http://127.0.0.1:${server.address().port}`;
    for (const org of [a,b]) {
      const activation = await request(org, base(org) + '/activate', {}); assert.equal(activation.status,200);
      const role = await request(org, base(org) + '/roles', { name: 'Coordinator', permission_keys: ['hr.staff','hr.chat.manage_groups','hr.chat.contacts_workforce'] }); org.role = role.data.role;
      for (const member of [org.member,org.peer]) assert.equal((await request(org, base(org) + '/assignments/' + member.membership_id, { role_id: org.role.role_id, status:'active' }, 'PUT')).status,200);
      await m.StoredFile.create({ organization_id:org.organization_id,owner_user_id:shared.user_id,object_name:org.slug + '/owned.pdf',purpose:'resumes' });
    }
  });
  after(async () => { for (const socket of sockets) socket.disconnect(); if (io) await new Promise((r) => io.close(r)); events.setRealtime(null); await db.dropSchema(schema,{cascade:true}); await db.close(); });
  test('custom chat grants retain creator/contact rules and unavailable HR recipients are excluded', async () => {
    const created = await request(a,'/api/chat',{ participant_ids:[peer.user_id],chat_type:'group',chat_name:'Custom group' },'POST',shared); assert.equal(created.status,201,JSON.stringify(created)); assert.equal(created.data.can_manage,true);
    await request(a,base(a) + '/roles/' + a.role.role_id,{permission_keys:['hr.staff','hr.chat.contacts_workforce']},'PATCH');
    assert.equal((await request(a,'/api/chat/' + created.data.chats_id,undefined,'GET',shared)).data.can_manage,false);
    await request(a,base(a)+'/assignments/'+a.peer.membership_id,{role_id:a.role.role_id,status:'revoked'},'PUT');
    const contacts = await request(a,'/api/chat/users',undefined,'GET',shared); assert.equal(contacts.status,200); assert.equal(contacts.data.users.some((u)=>u.user_id===peer.user_id),false);
    // A revoked recipient with a retained profile does not abort a legitimate leave submission's permission-holder notifications.
    const leave = await request(a,'/api/staff/leave',{ leave_type:'Annual',start_date:'2027-01-04',end_date:'2027-01-05',reason:'Test' },'POST',shared); assert.equal(leave.status,201,JSON.stringify(leave));
  });
  test('revocation disconnects only affected HR sockets and denies files, delivery and background work', {timeout:15000}, async () => {
    const a1=await socketFor(a),a2=await socketFor(a),bs=await socketFor(b); const received=[]; bs.on('notification_created',(event)=>received.push(event));
    assert.equal((await request(a,'/api/sign?name='+a.slug+'/owned.pdf',undefined,'GET',shared)).status,200);
    const tick=new Date('2026-11-22T18:00:00Z');
    const entries=[]; for (const org of [a,b]) entries.push(await m.Attendance.create({organization_id:org.organization_id,user_id:shared.user_id,work_date:'2026-11-22',clock_in:'2026-11-22T08:00:00Z',auto_clock_out_at:'2026-11-22T16:00:00Z'}));
    const disconnected=Promise.all([once(a1,'disconnect'),once(a2,'disconnect')]);
    assert.equal((await request(a,base(a)+'/assignments/'+a.member.membership_id,{role_id:a.role.role_id,status:'revoked'},'PUT')).status,200); await disconnected; assert.equal(bs.connected,true);
    const count=signed.length; assert.equal((await request(a,'/api/sign?name='+a.slug+'/owned.pdf',undefined,'GET',shared)).code,'PRODUCT_ASSIGNMENT_REQUIRED'); assert.equal(signed.length,count);
    assert.equal((await request(b,'/api/sign?name='+b.slug+'/owned.pdf',undefined,'GET',shared)).status,200);
    assert.equal(await events.emitToUser(io,shared.user_id,'notification_created',{marker:'denied'},a.organization_id),false);
    assert.equal(await events.emitToUser(io,shared.user_id,'notification_created',{marker:'survives'},b.organization_id),true); await wait(); assert.deepEqual(received.map((e)=>e.marker),['survives']);
    await require('../utils/attendanceScheduler').reconcileUnclosedAttendance(tick); assert.equal((await entries[0].reload()).status,'present'); assert.equal((await entries[1].reload()).status,'completed');
    const forbidden=connect(origin,{auth:{token:shared.token,organization_id:a.organization_id},transports:['websocket'],reconnection:false}); sockets.push(forbidden); assert.match((await once(forbidden,'connect_error'))[0].message,/Authentication/);
  });
}
