import type { FastifyInstance } from 'fastify';
import { isClassroomColor, pickLeastUsedColor, parseEmailList, EMAIL_LIST_MAX } from '@mathchois/shared';
import { authenticate } from '../middleware/auth.js';
import { requireRole } from '../middleware/roleGuard.js';
import {
  getTeacherClassrooms,
  getStudentClassrooms,
  getClassroomById,
  createClassroom,
  updateClassroom,
  deleteClassroom,
  getOtherClassrooms,
  getClassroomMembers,
  joinClassroomByCode,
  removeClassroomMember,
  isClassroomOwner,
  canAccessClassroom,
  getClassroomFileUrls,
  findSharedClassroomFileUrls,
} from '../services/classroom.service.js';
import { getChaptersByClassroom, getLinkedChapterIds } from '../services/chapter.service.js';
import { listClassroomInvites, addClassroomInvites, removeClassroomInvite } from '../services/classroomInvite.service.js';
import { removeFile, urlToStoragePath, removeDirectoryIfEmpty, urlToParentDir } from '../services/storage.service.js';

export async function classroomRoutes(app: FastifyInstance) {

  // ─── GET /api/classrooms — 교실 목록 ─────────

  app.get('/api/classrooms', {
    preHandler: [authenticate],
  }, async (request) => {
    const { sub, role } = request.user;
    if (role === 'teacher') {
      return getTeacherClassrooms(sub);
    }
    return getStudentClassrooms(sub);
  });

  // ─── POST /api/classrooms — 교실 생성 ────────

  app.post<{
    Body: { name: string; color?: string };
  }>('/api/classrooms', {
    preHandler: [authenticate, requireRole('teacher')],
  }, async (request, reply) => {
    const { name, color } = request.body;
    if (!name?.trim()) {
      return reply.status(400).send({ error: 'Name is required' });
    }
    // color 가 null/undefined 면 "안 보냄"으로 보고 검증하지 않는다
    if (color != null && !isClassroomColor(color)) {
      return reply.status(400).send({ error: 'Invalid color' });
    }
    // 색을 안 보내면 이 교사의 학급에서 가장 덜 쓰인 색
    const finalColor = color ?? pickLeastUsedColor(await getTeacherClassrooms(request.user.sub));
    const classroom = await createClassroom(request.user.sub, name.trim(), finalColor);
    return reply.status(201).send(classroom);
  });

  // ─── POST /api/classrooms/join — 코드로 참가 ──
  // ⚠️ /join은 /:id 보다 먼저 등록해야 Fastify가 'join'을 :id로 캡처하지 않음

  app.post<{
    Body: { code: string };
  }>('/api/classrooms/join', {
    preHandler: [authenticate, requireRole('student')],
  }, async (request, reply) => {
    const { code } = request.body;
    if (!code?.trim()) {
      return reply.status(400).send({ error: 'Code is required' });
    }
    const result = await joinClassroomByCode(request.user.sub, code);
    if (result.error) {
      return reply.status(400).send({ error: result.error });
    }
    return result;
  });

  // ─── GET /api/classrooms/other/:excludeId — 다른 교실 목록 (import/export)
  // ⚠️ /other/:excludeId도 /:id 보다 먼저 등록

  app.get<{ Params: { excludeId: string } }>('/api/classrooms/other/:excludeId', {
    preHandler: [authenticate, requireRole('teacher')],
  }, async (request) => {
    return getOtherClassrooms(request.user.sub, request.params.excludeId);
  });

  // ─── GET /api/classrooms/:id — 교실 상세 ─────
  // 소유 교사 또는 소속 학생만. 참가 코드(classCode)는 교사(소유자)에게만 보낸다
  // — 학생은 이미 참가했으므로 필요 없고, 다른 학생에게 다시 새지 않게 한다.

  app.get<{ Params: { id: string } }>('/api/classrooms/:id', {
    preHandler: [authenticate],
  }, async (request, reply) => {
    if (!(await canAccessClassroom(request.params.id, request.user))) {
      return reply.status(403).send({ error: 'Access denied' });
    }
    const classroom = await getClassroomById(request.params.id);
    if (!classroom) {
      return reply.status(404).send({ error: 'Classroom not found' });
    }
    if (request.user.role === 'teacher') return classroom;
    const { classCode: _classCode, ...rest } = classroom;
    return rest;
  });

  // ─── PATCH /api/classrooms/:id — 교실 수정 ───

  app.patch<{
    Params: { id: string };
    Body: { name?: string; color?: string; aiHubEnabled?: boolean; ibGuideEnabled?: boolean };
  }>('/api/classrooms/:id', {
    preHandler: [authenticate, requireRole('teacher')],
  }, async (request, reply) => {
    const isOwner = await isClassroomOwner(request.params.id, request.user.sub);
    if (!isOwner) {
      return reply.status(403).send({ error: 'Not the classroom owner' });
    }
    // 본문 통째 전달 금지 — teacherId·classCode 등은 무시하고 name/color/aiHubEnabled/ibGuideEnabled 만 반영
    const { name, color, aiHubEnabled, ibGuideEnabled } = request.body ?? {};
    if (name !== undefined && (typeof name !== 'string' || !name.trim())) {
      return reply.status(400).send({ error: 'Name is required' });
    }
    if (color !== undefined && !isClassroomColor(color)) {
      return reply.status(400).send({ error: 'Invalid color' });
    }
    if (aiHubEnabled !== undefined && typeof aiHubEnabled !== 'boolean') {
      return reply.status(400).send({ error: 'aiHubEnabled must be boolean' });
    }
    if (ibGuideEnabled !== undefined && typeof ibGuideEnabled !== 'boolean') {
      return reply.status(400).send({ error: 'ibGuideEnabled must be boolean' });
    }
    const patch = {
      ...(name !== undefined && { name: name.trim() }),
      ...(color !== undefined && { color }),
      ...(aiHubEnabled !== undefined && { aiHubEnabled }),
      ...(ibGuideEnabled !== undefined && { ibGuideEnabled }),
    };
    if (Object.keys(patch).length === 0) {
      return reply.status(400).send({ error: 'Nothing to update' });
    }
    const updated = await updateClassroom(request.params.id, patch);
    if (!updated) {
      return reply.status(404).send({ error: 'Classroom not found' });
    }
    return updated;
  });

  // ─── DELETE /api/classrooms/:id — 교실 삭제 ──

  app.delete<{ Params: { id: string } }>('/api/classrooms/:id', {
    preHandler: [authenticate, requireRole('teacher')],
  }, async (request, reply) => {
    const isOwner = await isClassroomOwner(request.params.id, request.user.sub);
    if (!isOwner) {
      return reply.status(403).send({ error: 'Not the classroom owner' });
    }

    // source 챕터가 다른 교실의 linked 챕터에 연결되어 있으면 삭제 차단
    const chaptersInClassroom = await getChaptersByClassroom(request.params.id);
    const sourceChaptersWithLinks = chaptersInClassroom.filter(
      (ch) => !ch.sourceChapterId, // source 챕터만 (linked가 아닌 것)
    );
    // 각 source 챕터가 외부 linked를 가지고 있는지 확인 (getChaptersByClassroom은 이미 페이지를 포함)
    // → linked 챕터는 sourceChapterId가 이 교실의 챕터 중 하나를 가리킴
    if (sourceChaptersWithLinks.length > 0) {
      for (const ch of sourceChaptersWithLinks) {
        const linkedIds = await getLinkedChapterIds(ch.id);
        if (linkedIds.length > 0) {
          return reply.status(403).send({
            error: '이 교실의 챕터를 공유하는 다른 학급이 있어 삭제할 수 없습니다. 공유된 챕터를 먼저 삭제하세요.',
            linkedChapterIds: linkedIds,
          });
        }
      }
    }

    // Storage 파일 정리: orphan 이미지·PDF만 삭제 (다른 교실에서 공유되지 않는 것)
    const fileUrls = await getClassroomFileUrls(request.params.id);
    const sharedUrls = await findSharedClassroomFileUrls(fileUrls, request.params.id);
    const sharedSet = new Set(sharedUrls);
    const orphanUrls = fileUrls.filter((url) => !sharedSet.has(url));

    app.log.info({ classroomId: request.params.id, total: fileUrls.length, shared: sharedUrls.length, orphans: orphanUrls.length }, 'Classroom storage cleanup');

    await deleteClassroom(request.params.id);

    // DB 삭제 후 orphan 파일 정리
    if (orphanUrls.length > 0) {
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

      app.log.info({ deleted: deleteResults.filter(Boolean).length, failed: deleteResults.filter((r) => !r).length }, 'Classroom file cleanup result');

      // 빈 디렉토리 정리 (챕터/과제 디렉토리별)
      const parentDirs = new Set<string>();
      for (const url of orphanUrls) {
        const parentDir = urlToParentDir(url);
        if (parentDir) {
          parentDirs.add(`${parentDir.bucket}|${parentDir.dir}`);
        }
      }
      for (const key of parentDirs) {
        const [bucket, dir] = key.split('|');
        await removeDirectoryIfEmpty(bucket, dir);
      }
    }

    return reply.status(204).send();
  });

  // ─── GET /api/classrooms/:id/members — 멤버 ──

  app.get<{ Params: { id: string } }>('/api/classrooms/:id/members', {
    preHandler: [authenticate],
  }, async (request, reply) => {
    if (!(await canAccessClassroom(request.params.id, request.user))) {
      return reply.status(403).send({ error: 'Access denied' });
    }
    return getClassroomMembers(request.params.id);
  });

  // ─── DELETE /api/classrooms/:id/members/:studentId

  app.delete<{
    Params: { id: string; studentId: string };
  }>('/api/classrooms/:id/members/:studentId', {
    preHandler: [authenticate],
  }, async (request, reply) => {
    const { id, studentId } = request.params;
    const { sub, role } = request.user;

    // 교사(소유자)이거나 본인이 탈퇴하는 경우만 허용
    if (role === 'teacher') {
      const isOwner = await isClassroomOwner(id, sub);
      if (!isOwner) return reply.status(403).send({ error: 'Not the classroom owner' });
    } else if (sub !== studentId) {
      return reply.status(403).send({ error: 'Cannot remove other students' });
    }

    await removeClassroomMember(id, studentId);
    return reply.status(204).send();
  });

  // ─── 학생 사전 등록 — 교사가 올린 이메일로 가입하면 코드 없이 바로 구성원 ─────

  // GET /api/classrooms/:id/invites — 가입 대기 명단(소유 교사)
  app.get<{ Params: { id: string } }>('/api/classrooms/:id/invites', {
    preHandler: [authenticate, requireRole('teacher')],
  }, async (request, reply) => {
    if (!(await isClassroomOwner(request.params.id, request.user.sub))) {
      return reply.status(403).send({ error: 'Not the classroom owner' });
    }
    return listClassroomInvites(request.params.id);
  });

  // POST /api/classrooms/:id/invites — { emails } 여러 개. 이미 가입한 학생은 바로 구성원, 아니면 대기 명단.
  app.post<{ Params: { id: string }; Body: { emails?: string[] | string } }>('/api/classrooms/:id/invites', {
    preHandler: [authenticate, requireRole('teacher')],
  }, async (request, reply) => {
    if (!(await isClassroomOwner(request.params.id, request.user.sub))) {
      return reply.status(403).send({ error: 'Not the classroom owner' });
    }
    const parsed = parseEmailList(request.body?.emails ?? '');
    if (parsed.tooMany) {
      return reply.status(400).send({ error: `한 번에 ${EMAIL_LIST_MAX}명까지 등록할 수 있습니다.` });
    }
    if (parsed.valid.length === 0) {
      return reply.status(400).send({ error: '등록할 이메일을 입력해 주세요.', invalid: parsed.invalid });
    }
    const result = await addClassroomInvites(request.params.id, parsed.valid, request.user.sub);
    return reply.status(201).send({ ...result, invalid: parsed.invalid });
  });

  // DELETE /api/classrooms/:id/invites/:inviteId
  app.delete<{ Params: { id: string; inviteId: string } }>('/api/classrooms/:id/invites/:inviteId', {
    preHandler: [authenticate, requireRole('teacher')],
  }, async (request, reply) => {
    if (!(await isClassroomOwner(request.params.id, request.user.sub))) {
      return reply.status(403).send({ error: 'Not the classroom owner' });
    }
    const removed = await removeClassroomInvite(request.params.id, request.params.inviteId);
    if (!removed) return reply.status(404).send({ error: 'Not found' });
    return reply.status(204).send();
  });
}
