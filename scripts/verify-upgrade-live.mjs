// Uses a temporary classroom only. No AI requests, real student data or API keys in output.
import assert from 'node:assert/strict'
import { createClient } from '@supabase/supabase-js'

const { SUPABASE_URL: url, SUPABASE_PUBLISHABLE_KEY: key, INTERACT_OWNER_KEY: ownerKey } = process.env
if (!url || !key || !ownerKey) throw new Error('Supply the existing backend configuration through environment variables.')
const clients = []
async function member() {
  const c = createClient(url, key, { db: { schema: 'interact' }, auth: { persistSession: false, autoRefreshToken: false } })
  clients.push(c)
  const { error } = await c.auth.signInAnonymously()
  if (error) throw new Error(error.message)
  return c
}
async function invoke(c, fn, body) {
  const { data, error } = await c.functions.invoke(fn, { body, headers: { 'x-interact-client': 'windows-app' } })
  if (error) {
    let message = error.message
    try { message += ': ' + (await error.context.json()).message } catch {}
    throw new Error(message)
  }
  return data
}
let sessionId, presenterToken
const teacher = await member()
const check = label => console.log('PASS', label)
try {
  const created = await invoke(teacher, 'create-session', { title: 'InterAct upgrade verification 2026-12-04', ownerKey })
  ;({ sessionId, presenterToken } = created)
  assert(sessionId && presenterToken)
  const present = body => invoke(teacher, 'presenter-action', { sessionId, presenterToken, ...body })
  const learners = await Promise.all([member(), member()])
  const joined = await Promise.all(learners.map((c, i) => invoke(c, 'participant-action', {
    action: 'join_session', sessionReference: sessionId, name: `Upgrade test ${i + 1}`, deviceId: crypto.randomUUID(),
  })))
  const ids = joined.map(j => j.participant.id)
  const learn = (i, body) => invoke(learners[i], 'participant-action', {
    sessionId, participantId: ids[i], participantToken: joined[i].participantToken, ...body,
  })
  const groups = (await present({ action: 'change_classroom_groups', operation: 'generate', change: {
    groups: [{ name: 'Verification A', icon: 'A' }, { name: 'Verification B', icon: 'B' }],
  } })).groups
  assert.equal(groups.groups.length, 2)
  const opened = (await present({ action: 'change_classroom_groups', operation: 'open', change: { allowCustom: false } })).groups
  const chosen = (await learn(0, { action: 'choose_classroom_group', groupId: groups.groups[0].id, round: opened.round })).groups
  assert.equal(chosen.members[ids[0]], groups.groups[0].id)
  check('teacher creates groups; learner chooses a group')
  const forbidden = await learners[1].rpc('change_classroom_groups', { target_session: sessionId, actor: null, operation: 'close', input: {} })
  assert(forbidden.error)
  check('learner cannot call privileged group RPC directly')

  async function question(type) {
    const upload = await present({ action: 'prepare_screenshot_upload', fileName: 'verification.png' })
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aWQAAAABJRU5ErkJggg==', 'base64')
    const { error } = await teacher.storage.from('interact-screenshots').uploadToSignedUrl(upload.storagePath, upload.uploadToken, png, { contentType: 'image/png' })
    if (error) throw new Error(error.message)
    return (await present({ action: 'create_question', questionType: type, screenshotId: upload.screenshotId,
      storagePath: upload.storagePath, promptText: '', options: [], shareScreenshot: false,
      prepareSeconds: null, answerSeconds: null, boardFormats: ['text'], targetParticipantIds: [ids[0]],
    })).question
  }
  const q = await question('short_answer')
  assert.deepEqual(q.target_participant_ids, [ids[0]])
  const answer = i => ({ session_id: sessionId, question_id: q.id, participant_id: ids[i],
    participant_name: joined[i].participant.name, answer_text: 'synthetic verification answer', round: q.answer_round })
  const accepted = await learners[0].from('answers').insert(answer(0)).setHeader('x-interact-participant-token', joined[0].participantToken)
  assert.ifError(accepted.error)
  const denied = await learners[1].from('answers').insert(answer(1)).setHeader('x-interact-participant-token', joined[1].participantToken)
  assert(denied.error)
  const { progress } = await present({ action: 'assignment_progress', questionId: q.id })
  assert.deepEqual(progress.expectedIds, [ids[0]])
  assert.deepEqual(progress.submittedIds, [ids[0]])
  check('group dispatch accepts its recipient, rejects the other learner and reports correct progress')
  const { question: repeat } = await present({ action: 'repeat_assignment', questionId: q.id, requestId: crypto.randomUUID() })
  assert.equal(repeat.repeat_root_id, q.id)
  assert.deepEqual(repeat.target_participant_ids, [ids[0]])
  check('repeat assignment preserves the selected audience')

  const board = await question('board')
  const posted = await learners[0].from('board_posts').insert({ session_id: sessionId, question_id: board.id,
    participant_id: ids[0], participant_name: joined[0].participant.name, kind: 'text', body: 'synthetic verification post',
    anonymous_at_display: true }).setHeader('x-interact-participant-token', joined[0].participantToken)
  assert.ifError(posted.error)
  const wall = await learn(0, { action: 'get_group_board_wall', questionId: board.id })
  assert.equal(wall.posts.length, 1)
  await assert.rejects(learn(1, { action: 'get_group_board_wall', questionId: board.id }))
  const direct = await learners[0].from('board_posts').select('id').eq('question_id', board.id)
  assert.ifError(direct.error)
  assert.equal(direct.data.length, 0)
  check('group board uses the authenticated Edge path and excludes the other group')
} finally {
  if (sessionId && presenterToken) {
    await invoke(teacher, 'presenter-action', { action: 'delete_session', sessionId, presenterToken, ownerKey })
    const remaining = await teacher.from('sessions').select('id').eq('id', sessionId)
    assert.ifError(remaining.error)
    assert.equal(remaining.data.length, 0)
    check('temporary classroom and its dependent data removed')
  }
  for (const c of clients) await c.removeAllChannels()
}
