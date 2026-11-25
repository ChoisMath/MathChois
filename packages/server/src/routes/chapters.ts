import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { authenticate } from '../middleware/auth.js';
import { requireRole } from '../middleware/roleGuard.js';
import {
  getChaptersByClassroom,
  getChapterById,
  createChapter,
  createChapterUnlessTitleTaken,
  updateChapter,
  deleteChapter,
  reorderChapters,
  getChapterClassroomId,
  getLinkedChapterIds,
  isLinkedChapter,
} from '../services/chapter.service.js';
import { getPageFileUrls, findSharedFileUrls } from '../services/page.service.js';
import { isClassroomOwner, canAccessClassroom } from '../services/classroom.service.js';
import { isUnitInClassroom } from '../services/unit.service.js';
import { removeFile, urlToStoragePath, removeDirectoryIfEmpty, urlToParentDir } from '../services/storage.service.js';

const unitIdSchema = z.string().uuid().nullable().optional();
const patchChapterBody = z.object({
  title: z.string().optional(),
  description: z.string().nullable().optional(),
  unitId: unitIdSchema,
});

export async function chapterRoutes(app: FastifyInstance) {

  // ─── GET /api/classrooms/:cid/chapters — 챕터 목록 ───

  app.get<{ Params: { cid: string } }>('/api/classrooms/:cid/chapters', {
    preHandler: [authenticate],
  }, async (request, reply) => {
    if (!(await canAccessClassroom(request.params.cid, request.user))) {
      return reply.status(403).send({ error: 'Access denied' });
    }
    // 학생에게는 숨김 단원의 챕터를 목록에서 뺀다(상세 주소 접근은 막지 않는다).
    return getChaptersByClassroom(request.params.cid, { studentView: request.user.role === 'student' });
  });

  // ─── GET /api/chapters/:id — 챕터 상세 ────────

  app.get<{ Params: { id: string } }>('/api/chapters/:id', {
    preHandler: [authenticate],
  }, async (request, reply) => {
    const chapter = await getChapterById(request.params.id);
    if (!chapter) {
      return reply.status(404).send({ error: 'Chapter not found' });
    }
    return chapter;
  });

  // ─── POST /api/classrooms/:cid/chapters — 챕터 생성 ──

  app.post<{
    Params: { cid: string };
    Body: { title: string; description?: string; position?: number; unitId?: string | null };
  }>('/api/classrooms/:cid/chapters', {
    preHandler: [authenticate, requireRole('teacher')],
  }, async (request, reply) => {
    const { cid } = request.params;
    const isOwner = await isClassroomOwner(cid, request.user.sub);
    if (!isOwner) {
      return reply.status(403).send({ error: 'Not the classroom owner' });
    }

    const { title, description, position } = request.body;
    if (!title?.trim()) {
      return reply.status(400).send({ error: 'Title is required' });
    }
    const unitParsed = unitIdSchema.safeParse(request.body.unitId);
    if (!unitParsed.success) {
      return reply.status(400).send({ error: unitParsed.error.issues[0]?.message ?? '요청 형식이 올바르지 않습니다.' });
    }
    const unitId = unitParsed.data ?? null;
    if (unitId && !(await isUnitInClassroom(unitId, cid))) {
      return reply.status(400).send({ error: '이 학급의 단원이 아닙니다' });
    }

    const chapter = await createChapter({
      classroomId: cid,
      title: title.trim(),
      description: description?.trim() || null,
      position,
      unitId,
    });
    return reply.status(201).send(chapter);
  });

  // ─── PATCH /api/chapters/:id — 챕터 수정 ─────

  app.patch<{
    Params: { id: string };
    Body: { title?: string; description?: string | null; unitId?: string | null };
  }>('/api/chapters/:id', {
    preHandler: [authenticate, requireRole('teacher')],
  }, async (request, reply) => {
    const classroomId = await getChapterClassroomId(request.params.id);
    if (!classroomId) {
      return reply.status(404).send({ error: 'Chapter not found' });
    }
    const isOwner = await isClassroomOwner(classroomId, request.user.sub);
    if (!isOwner) {
      return reply.status(403).send({ error: 'Not the classroom owner' });
    }

    // title / description / unitId 만 반영한다(classroomId 등 다른 키는 무시).
    const parsed = patchChapterBody.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.issues[0]?.message ?? '요청 형식이 올바르지 않습니다.' });
    }
    const { unitId } = parsed.data;
    if (unitId && !(await isUnitInClassroom(unitId, classroomId))) {
      return reply.status(400).send({ error: '이 학급의 단원이 아닙니다' });
    }

    const updated = await updateChapter(request.params.id, parsed.data);
    return updated;
  });

  // ─── DELETE /api/chapters/:id — 챕터 삭제 ─────

  app.delete<{ Params: { id: string } }>('/api/chapters/:id', {
    preHandler: [authenticate, requireRole('teacher')],
  }, async (request, reply) => {
    const classroomId = await getChapterClassroomId(request.params.id);
    if (!classroomId) {
      return reply.status(404).send({ error: 'Chapter not found' });
    }
    const isOwner = await isClassroomOwner(classroomId, request.user.sub);
    if (!isOwner) {
      return reply.status(403).send({ error: 'Not the classroom owner' });
    }

    // source 챕터 삭제 시: linked 챕터가 있으면 차단
    const linkedIds = await getLinkedChapterIds(request.params.id);
    if (linkedIds.length > 0) {
      return reply.status(403).send({
        error: '이 챕터를 공유하는 다른 학급이 있어 삭제할 수 없습니다. 공유된 챕터를 먼저 삭제하세요.',
        linkedChapterIds: linkedIds,
      });
    }

    // Storage 파일 정리: linked 챕터는 자체 페이지가 없으므로 빈 배열 반환됨
    const fileUrls = await getPageFileUrls(request.params.id);
    const sharedUrls = await findSharedFileUrls(fileUrls, request.params.id);
    const sharedSet = new Set(sharedUrls);
    const orphanUrls = fileUrls.filter((url) => !sharedSet.has(url));

    app.log.info({ chapterId: request.params.id, total: fileUrls.length, shared: sharedUrls.length, orphans: orphanUrls.length }, 'Chapter storage cleanup');

    await deleteChapter(request.params.id);

    // DB 삭제 후 orphan 파일 정리
    const deleteResults = await Promise.all(
      orphanUrls.map(async (url) => {
        const parsed = urlToStoragePath(url);
        if (!parsed) {
          app.log.warn({ url }, 'Failed to parse storage URL');
          return false;
        }
        const ok = await removeFile(parsed.bucket, parsed.path);
        if (!ok) app.log.warn({ bucket: parsed.bucket, path: parsed.path }, 'Failed to delete orphan file');
        return ok;
      }),
    );

    app.log.info({ deleted: deleteResults.filter(Boolean).length, failed: deleteResults.filter((r) => !r).length }, 'Chapter file cleanup result');

    // orphan 파일 삭제 후, 빈 디렉토리 정리
    if (orphanUrls.length > 0) {
      const parentDir = urlToParentDir(orphanUrls[0]);
      if (parentDir) {
        await removeDirectoryIfEmpty(parentDir.bucket, parentDir.dir);
      }
    }

    return reply.status(204).send();
  });

  // ─── PUT /api/chapters/reorder — 순서 일괄 변경 ───

  app.put<{
    Body: { items: { id: string; position: number }[] };
  }>('/api/chapters/reorder', {
    preHandler: [authenticate, requireRole('teacher')],
  }, async (request) => {
    await reorderChapters(request.body.items);
    return { ok: true };
  });

  // ─── POST /api/chapters/:id/import — 챕터 공유 (source reference) ──

  app.post<{
    Params: { id: string };
    Body: { targetClassroomId: string; unitId?: string | null };
  }>('/api/chapters/:id/import', {
    preHandler: [authenticate, requireRole('teacher')],
  }, async (request, reply) => {
    const sourceChapter = await getChapterById(request.params.id);
    if (!sourceChapter) {
      return reply.status(404).send({ error: 'Source chapter not found' });
    }

    // source 챕터의 교실 소유권 확인
    const isSourceOwner = await isClassroomOwner(sourceChapter.classroomId, request.user.sub);
    if (!isSourceOwner) {
      return reply.status(403).send({ error: 'Not the source classroom owner' });
    }

    const isTargetOwner = await isClassroomOwner(request.body.targetClassroomId, request.user.sub);
    if (!isTargetOwner) {
      return reply.status(403).send({ error: 'Not the target classroom owner' });
    }

    // 단원은 대상 학급 기준으로 검사한다(원본 학급의 단원이 아님).
    const unitParsed = unitIdSchema.safeParse(request.body.unitId);
    if (!unitParsed.success) {
      return reply.status(400).send({ error: unitParsed.error.issues[0]?.message ?? '요청 형식이 올바르지 않습니다.' });
    }
    const unitId = unitParsed.data ?? null;
    if (unitId && !(await isUnitInClassroom(unitId, request.body.targetClassroomId))) {
      return reply.status(400).send({ error: '이 학급의 단원이 아닙니다' });
    }

    // 체인 방지: source가 이미 linked이면 원본의 sourceChapterId 사용
    const effectiveSourceId = sourceChapter.sourceChapterId ?? sourceChapter.id;

    // 새 챕터 생성 (페이지 복제 없이 source 참조만 설정).
    // 대상 학급에 같은 이름의 챕터가 이미 있으면 다시 넣지 않는다.
    const newChapter = await createChapterUnlessTitleTaken({
      classroomId: request.body.targetClassroomId,
      title: sourceChapter.title,
      description: sourceChapter.description,
      sourceChapterId: effectiveSourceId,
      unitId,
    });
    if (!newChapter) {
      return reply.status(409).send({ error: '이 클래스에 같은 이름의 챕터가 이미 있습니다.', code: 'DUPLICATE_TITLE' });
    }

    return reply.status(201).send(newChapter);
  });
}
