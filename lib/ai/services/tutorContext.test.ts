import { resolveTutorContext } from './tutorContext';
import { Lesson, Module, Assignment } from '@/lib/models';
jest.mock('@/lib/models', () => ({ Lesson: { findById: jest.fn(), find: jest.fn() }, Module: { findOne: jest.fn(), find: jest.fn() }, Assignment: { findOne: jest.fn() } }));
const course = { _id: 'course', title: 'Course', description: 'Overview' };
const validId = '507f1f77bcf86cd799439011';
beforeEach(() => jest.resetAllMocks());
it('rejects lessons from another course', async () => {
  (Lesson.findById as jest.Mock).mockResolvedValue({ module: 'elsewhere', isPublished: true });
  (Module.findOne as jest.Mock).mockResolvedValue(null);
  await expect(resolveTutorContext(course as never, { type: 'lesson', entityId: validId })).rejects.toThrow('does not belong');
});
it('reads fresh lesson content, takeaways and resources on each request', async () => {
  (Module.findOne as jest.Mock).mockResolvedValue({ title: 'Module', isPublished: true });
  (Lesson.findById as jest.Mock).mockResolvedValue({ title: 'Lesson', isPublished: true, content: 'Updated content', keyTakeaways: ['Remember'], learningResources: [{ title: 'Practice', url: 'https://example.com' }] });
  const context = await resolveTutorContext(course as never, { type: 'lesson', entityId: validId });
  expect(context.pageContent).toContain('Updated content');
  expect(context.pageContent).toContain('Practice');
});
it('rejects published lesson in an unpublished module for non-editors but allows editors', async () => {
  (Module.findOne as jest.Mock).mockResolvedValue({ title: 'Draft Module', isPublished: false });
  (Lesson.findById as jest.Mock).mockResolvedValue({ title: 'Lesson', module: 'mod1', isPublished: true, content: 'Secret lesson content' });
  await expect(resolveTutorContext(course as never, { type: 'lesson', entityId: validId }, false)).rejects.toThrow('Lesson not found');
  const context = await resolveTutorContext(course as never, { type: 'lesson', entityId: validId }, true);
  expect(context.pageTitle).toBe('Lesson');
  expect(context.pageContent).toContain('Secret lesson content');
});
it('rejects unpublished lesson in a published module for non-editors but allows editors', async () => {
  (Module.findOne as jest.Mock).mockResolvedValue({ title: 'Published Module', isPublished: true });
  (Lesson.findById as jest.Mock).mockResolvedValue({ title: 'Draft Lesson', module: 'mod1', isPublished: false, content: 'Draft content' });
  await expect(resolveTutorContext(course as never, { type: 'lesson', entityId: validId }, false)).rejects.toThrow('Lesson not found');
  const context = await resolveTutorContext(course as never, { type: 'lesson', entityId: validId }, true);
  expect(context.pageTitle).toBe('Draft Lesson');
});
it('rejects unpublished module context for non-editors but allows editors', async () => {
  (Module.findOne as jest.Mock).mockResolvedValue({ _id: 'mod1', title: 'Draft Module', description: 'Hidden', isPublished: false });
  (Lesson.find as jest.Mock).mockReturnValue({ select: jest.fn().mockReturnValue({ sort: jest.fn().mockResolvedValue([]) }) });
  await expect(resolveTutorContext(course as never, { type: 'module', entityId: validId }, false)).rejects.toThrow('Module not found');
  const context = await resolveTutorContext(course as never, { type: 'module', entityId: validId }, true);
  expect(context.pageTitle).toBe('Draft Module');
});
it('rejects assignment context with 403 when caller cannot read assignments', async () => {
  await expect(
    resolveTutorContext(course as never, { type: 'assignment', entityId: validId }, false, false)
  ).rejects.toMatchObject({ message: 'Forbidden', status: 403 });
  expect(Assignment.findOne).not.toHaveBeenCalled();
});
it('includes assignment instructions without answer keys or submissions when assignment access is granted', async () => {
  (Assignment.findOne as jest.Mock).mockResolvedValue({ title: 'Quiz', isPublished: true, description: 'Topic', instructions: 'Instructions', questions: [{ correctAnswer: 'SECRET' }], submissions: ['PRIVATE'] });
  const context = await resolveTutorContext(course as never, { type: 'assignment', entityId: validId }, false, true);
  expect(context.pageContent).toContain('Instructions');
  expect(JSON.stringify(context)).not.toMatch(/SECRET|PRIVATE/);
});
it('rejects unpublished assignment for non-editors even when assignment reading is allowed', async () => {
  (Assignment.findOne as jest.Mock).mockResolvedValue({ title: 'Draft Quiz', isPublished: false, description: 'Secret', instructions: 'Secret' });
  await expect(
    resolveTutorContext(course as never, { type: 'assignment', entityId: validId }, false, true)
  ).rejects.toThrow('Assignment not found');
  const context = await resolveTutorContext(course as never, { type: 'assignment', entityId: validId }, true, true);
  expect(context.pageTitle).toBe('Draft Quiz');
});
it('treats a quiz with no questions as unpublished for non-editors', async () => {
  (Assignment.findOne as jest.Mock).mockResolvedValue({ title: 'Module test', assignmentType: 'quiz', questions: [], isPublished: true });
  await expect(resolveTutorContext(course as never, { type: 'assignment', entityId: validId }, false, true)).rejects.toThrow('Assignment not found');
  const context = await resolveTutorContext(course as never, { type: 'assignment', entityId: validId }, true);
  expect(context.pageTitle).toBe('Module test');
});
