import { connectTestDb, clearTestDb, disconnectTestDb } from '../../helpers/db';
import { createTestUser, createTestCourse, createTestModule, createTestEnrollment } from '../../helpers/fixtures';
import { buildRequest } from '../../helpers/api';
import { AIChatSession, Course, Enrollment, Lesson } from '@/lib/models';
import { POST as chat } from '@/app/api/ai/chat/route';
import { GET as getContext } from '@/app/api/ai/chat/context/route';
import { POST as newChat, GET as listChats } from '@/app/api/ai/chat/sessions/route';
import { GET as getChat, DELETE as deleteChat } from '@/app/api/ai/chat/[sessionId]/route';

const mockChat = jest.fn().mockResolvedValue({ content: '**Answer**' });
jest.mock('@/lib/ai', () => ({ createAIProvider: jest.fn(), resolveProvider: () => ({ provider: 'openrouter', apiKey: 'key', model: 'test' }) }));
jest.mock('@/lib/ai/services/tutor', () => ({ AITutorService: jest.fn().mockImplementation(() => ({ chat: mockChat })) }));
jest.mock('@/lib/ai/utils/userPreferences', () => ({ getUserAIPreferences: jest.fn() }));
jest.mock('@/lib/ai/rateLimit', () => ({ enforceAIRateLimit: jest.fn().mockResolvedValue({ blocked: false, result: {} }), addRateLimitHeaders: jest.fn() }));
jest.mock('@/lib/logger', () => ({ captureException: jest.fn() }));
beforeAll(connectTestDb, 30000);
afterEach(async () => { await clearTestDb(); jest.clearAllMocks(); });
afterAll(disconnectTestDb, 30000);
async function fixture() {
  const { user, token } = await createTestUser();
  const { course } = await createTestCourse(user._id.toString(), { owner: user._id });
  const { module } = await createTestModule(course._id);
  const lesson = await Lesson.create({ title: 'Limits', module: module._id, content: 'Initial content', isPublished: true });
  return { user, token, courseId: course._id.toString(), lesson };
}
it('keeps a conversation across focus changes and resumes only the active chat', async () => {
  const { user, token, courseId, lesson } = await fixture();
  const first = await chat(buildRequest('POST', '/api/ai/chat', { token, body: { courseId, lessonId: lesson._id.toString(), message: 'First question' } }));
  expect(first.status).toBe(200);
  const { sessionId } = await first.json();
  const second = await chat(buildRequest('POST', '/api/ai/chat', { token, body: { courseId, pageContext: { type: 'overview' }, message: 'Second question' } }));
  expect((await second.json()).sessionId).toBe(sessionId);
  expect((await AIChatSession.findById(sessionId))?.messages).toHaveLength(4);
  const reset = await newChat(buildRequest('POST', '/api/ai/chat/sessions', { token, body: { courseId } }));
  expect(reset.status).toBe(200);
  expect((await AIChatSession.findById(sessionId))?.isActive).toBe(false);
  const third = await chat(buildRequest('POST', '/api/ai/chat', { token, body: { courseId, message: 'New question' } }));
  expect((await third.json()).sessionId).not.toBe(sessionId);
  const active = await listChats(buildRequest('GET', `/api/ai/chat/sessions?courseId=${courseId}&active=true`, { token }));
  expect((await active.json()).sessions).toHaveLength(1);
  expect(await AIChatSession.countDocuments({ user: user._id, course: courseId })).toBe(2);
});
it('resolves updated lesson content and rejects cross-course focus', async () => {
  const { token, courseId, lesson } = await fixture();
  await Lesson.findByIdAndUpdate(lesson._id, { content: 'Updated content', keyTakeaways: ['Fresh takeaway'] });
  const response = await chat(buildRequest('POST', '/api/ai/chat', { token, body: { courseId, lessonId: lesson._id.toString(), message: 'Explain' } }));
  expect(response.status).toBe(200);
  expect(mockChat).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ pageContent: expect.stringContaining('Updated content') }));
  const other = await fixture();
  const foreign = await chat(buildRequest('POST', '/api/ai/chat', { token, body: { courseId, lessonId: other.lesson._id.toString(), message: 'Explain' } }));
  expect(foreign.status).toBe(404);
});
it('rejects session access by another user and session reuse in another course', async () => {
  const first = await fixture();
  const second = await fixture();
  const session = await AIChatSession.create({ user: first.user._id, course: first.courseId, provider: 'openrouter', messages: [] });
  const denied = await getChat(buildRequest('GET', `/api/ai/chat/${session._id}`, { token: second.token }), { params: Promise.resolve({ sessionId: session._id.toString() }) });
  expect(denied.status).toBe(404);
  const deniedReuse = await chat(buildRequest('POST', '/api/ai/chat', { token: second.token, body: { courseId: second.courseId, sessionId: session._id.toString(), message: 'Explain' } }));
  expect(deniedReuse.status).toBe(404);
});
it.each(['openai', 'anthropic', 'cerebras', 'gemini', 'openrouter'])('validates chat sessions for %s', async provider => {
  const { user, courseId } = await fixture();
  const session = await AIChatSession.create({ user: user._id, course: courseId, provider, messages: [] });
  expect(session.provider).toBe(provider);
});

describe('Tutor context access control for unpublished modules', () => {
  it('blocks non-editors including shared-with users from draft lesson/module context while allowing published context for shared-with and draft context for editors', async () => {
    const { user: owner, token: ownerToken } = await createTestUser();
    const { user: student, token: studentToken } = await createTestUser();
    const { user: sharedUser, token: sharedToken } = await createTestUser();
    const { token: adminToken } = await createTestUser({ role: 'admin' });

    const { course } = await createTestCourse(owner._id.toString(), { owner: owner._id, accessLevel: 'published' });
    await Course.findByIdAndUpdate(course._id, { $push: { sharedWith: sharedUser._id } });
    await createTestEnrollment(course._id, student._id);

    const { module: draftModule } = await createTestModule(course._id, { title: 'Draft Module', isPublished: false });
    const { module: pubModule } = await createTestModule(course._id, { title: 'Published Module', isPublished: true });
    const lessonInDraftModule = await Lesson.create({ title: 'Published Lesson In Draft Module', module: draftModule._id, content: 'Secret draft module lesson', isPublished: true });
    const lessonInPubModule = await Lesson.create({ title: 'Published Lesson In Pub Module', module: pubModule._id, content: 'Visible lesson', isPublished: true });

    // Non-editors (enrolled student and shared-with user) cannot access lesson or module in unpublished module via context or chat
    for (const token of [studentToken, sharedToken]) {
      const lessonCtx = await getContext(buildRequest('GET', `/api/ai/chat/context?courseId=${course._id}&type=lesson&entityId=${lessonInDraftModule._id}`, { token }));
      expect(lessonCtx.status).toBe(404);

      const lessonChat = await chat(buildRequest('POST', '/api/ai/chat', { token, body: { courseId: course._id.toString(), lessonId: lessonInDraftModule._id.toString(), message: 'Tell me about this' } }));
      expect(lessonChat.status).toBe(404);

      const modCtx = await getContext(buildRequest('GET', `/api/ai/chat/context?courseId=${course._id}&type=module&entityId=${draftModule._id}`, { token }));
      expect(modCtx.status).toBe(404);

      const modChat = await chat(buildRequest('POST', '/api/ai/chat', { token, body: { courseId: course._id.toString(), pageContext: { type: 'module', entityId: draftModule._id.toString() }, message: 'Summarize module' } }));
      expect(modChat.status).toBe(404);
    }
    expect(mockChat).not.toHaveBeenCalled();

    // Non-editors (including shared-with) CAN access published lesson in published module
    for (const token of [studentToken, sharedToken]) {
      const pubCtx = await getContext(buildRequest('GET', `/api/ai/chat/context?courseId=${course._id}&type=lesson&entityId=${lessonInPubModule._id}`, { token }));
      expect(pubCtx.status).toBe(200);
      const pubChat = await chat(buildRequest('POST', '/api/ai/chat', { token, body: { courseId: course._id.toString(), lessonId: lessonInPubModule._id.toString(), message: 'Explain published lesson' } }));
      expect(pubChat.status).toBe(200);
    }

    // Editors (owner, admin) can access draft module context
    for (const token of [ownerToken, adminToken]) {
      const lessonCtx = await getContext(buildRequest('GET', `/api/ai/chat/context?courseId=${course._id}&type=lesson&entityId=${lessonInDraftModule._id}`, { token }));
      expect(lessonCtx.status).toBe(200);
      const modCtx = await getContext(buildRequest('GET', `/api/ai/chat/context?courseId=${course._id}&type=module&entityId=${draftModule._id}`, { token }));
      expect(modCtx.status).toBe(200);
    }
  });
});

describe('Chat session list, detail, resume, and deletion after access loss or soft delete', () => {
  it('hides sessions for lost-access and soft-deleted courses in list, detail, and resume, while still allowing owner deletion', async () => {
    const { user: instructor } = await createTestUser();
    const { user: learner, token: learnerToken } = await createTestUser();
    const { user: otherUser, token: otherToken } = await createTestUser();

    const { course: viewableCourse } = await createTestCourse(instructor._id.toString(), { title: 'Viewable Course', accessLevel: 'published' });
    const { course: lostAccessCourse } = await createTestCourse(instructor._id.toString(), { title: 'Lost Access Course', accessLevel: 'restricted' });
    const { course: deletedCourse } = await createTestCourse(instructor._id.toString(), { title: 'Deleted Course', accessLevel: 'published' });

    // Learner originally enrolled in lostAccessCourse, then loses access
    const { enrollment } = await createTestEnrollment(lostAccessCourse._id, learner._id);
    const viewableSession = await AIChatSession.create({ user: learner._id, course: viewableCourse._id, title: 'Viewable chat', provider: 'openrouter', messages: [{ role: 'user', content: 'hi', timestamp: new Date() }] });
    const lostAccessSession = await AIChatSession.create({ user: learner._id, course: lostAccessCourse._id, title: 'Lost access chat', provider: 'openrouter', messages: [{ role: 'user', content: 'secret', timestamp: new Date() }] });
    const deletedCourseSession = await AIChatSession.create({ user: learner._id, course: deletedCourse._id, title: 'Deleted course chat', provider: 'openrouter', messages: [{ role: 'user', content: 'old', timestamp: new Date() }] });

    // Revoke access to lostAccessCourse and soft-delete deletedCourse
    await Enrollment.deleteOne({ _id: enrollment._id });
    await Course.findByIdAndUpdate(deletedCourse._id, { deletedAt: new Date() });

    // 1. Session list without courseId omits lost-access and soft-deleted course sessions
    const listRes = await listChats(buildRequest('GET', '/api/ai/chat/sessions', { token: learnerToken }));
    expect(listRes.status).toBe(200);
    const listBody = await listRes.json();
    expect(listBody.sessions).toHaveLength(1);
    expect(listBody.sessions[0]._id).toBe(viewableSession._id.toString());
    expect(listBody.pagination.total).toBe(1);

    // 2. Session list with courseId rejects lost-access (403) and soft-deleted (404)
    const lostList = await listChats(buildRequest('GET', `/api/ai/chat/sessions?courseId=${lostAccessCourse._id}`, { token: learnerToken }));
    expect(lostList.status).toBe(403);
    const deletedList = await listChats(buildRequest('GET', `/api/ai/chat/sessions?courseId=${deletedCourse._id}`, { token: learnerToken }));
    expect(deletedList.status).toBe(404);

    // 3. Session detail allows viewable, rejects lost-access (403) and soft-deleted (404, not 500)
    const okDetail = await getChat(buildRequest('GET', `/api/ai/chat/${viewableSession._id}`, { token: learnerToken }), { params: Promise.resolve({ sessionId: viewableSession._id.toString() }) });
    expect(okDetail.status).toBe(200);
    const lostDetail = await getChat(buildRequest('GET', `/api/ai/chat/${lostAccessSession._id}`, { token: learnerToken }), { params: Promise.resolve({ sessionId: lostAccessSession._id.toString() }) });
    expect(lostDetail.status).toBe(403);
    const deletedDetail = await getChat(buildRequest('GET', `/api/ai/chat/${deletedCourseSession._id}`, { token: learnerToken }), { params: Promise.resolve({ sessionId: deletedCourseSession._id.toString() }) });
    expect(deletedDetail.status).toBe(404);

    // 4. Resuming sessions for lost-access or soft-deleted courses is rejected without AI call
    const lostResume = await chat(buildRequest('POST', '/api/ai/chat', { token: learnerToken, body: { courseId: lostAccessCourse._id.toString(), sessionId: lostAccessSession._id.toString(), message: 'Continue' } }));
    expect(lostResume.status).toBe(403);
    const deletedResume = await chat(buildRequest('POST', '/api/ai/chat', { token: learnerToken, body: { courseId: deletedCourse._id.toString(), sessionId: deletedCourseSession._id.toString(), message: 'Continue' } }));
    expect(deletedResume.status).toBe(404);
    const crossResume = await chat(buildRequest('POST', '/api/ai/chat', { token: learnerToken, body: { courseId: viewableCourse._id.toString(), sessionId: lostAccessSession._id.toString(), message: 'Continue' } }));
    expect(crossResume.status).toBe(404);
    expect(mockChat).not.toHaveBeenCalled();

    // 5. Another user cannot delete learner's session, but learner CAN still delete their own lost-access and soft-deleted sessions
    const otherDelete = await deleteChat(buildRequest('DELETE', `/api/ai/chat/${lostAccessSession._id}`, { token: otherToken }), { params: Promise.resolve({ sessionId: lostAccessSession._id.toString() }) });
    expect(otherDelete.status).toBe(404);
    expect(otherUser._id).toBeDefined();

    const delLost = await deleteChat(buildRequest('DELETE', `/api/ai/chat/${lostAccessSession._id}`, { token: learnerToken }), { params: Promise.resolve({ sessionId: lostAccessSession._id.toString() }) });
    expect(delLost.status).toBe(200);
    expect(await AIChatSession.findById(lostAccessSession._id)).toBeNull();

    const delDeleted = await deleteChat(buildRequest('DELETE', `/api/ai/chat/${deletedCourseSession._id}`, { token: learnerToken }), { params: Promise.resolve({ sessionId: deletedCourseSession._id.toString() }) });
    expect(delDeleted.status).toBe(200);
    expect(await AIChatSession.findById(deletedCourseSession._id)).toBeNull();
  });

  it('returns empty list when all user chat sessions belong to inaccessible or soft-deleted courses', async () => {
    const { user: instructor } = await createTestUser();
    const { user: learner, token: learnerToken } = await createTestUser();
    const { course: deletedCourse } = await createTestCourse(instructor._id.toString(), { accessLevel: 'published' });
    await AIChatSession.create({ user: learner._id, course: deletedCourse._id, title: 'Old chat', provider: 'openrouter', messages: [] });
    await Course.findByIdAndUpdate(deletedCourse._id, { deletedAt: new Date() });

    const listRes = await listChats(buildRequest('GET', '/api/ai/chat/sessions', { token: learnerToken }));
    expect(listRes.status).toBe(200);
    const body = await listRes.json();
    expect(body.sessions).toEqual([]);
    expect(body.pagination.total).toBe(0);
  });
});
