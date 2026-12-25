import { prisma } from '../../../db';

export async function findActiveOrLatestMeetingRoom(conversationId: string) {
  return prisma.meetingRoom.findFirst({
    where: { conversationId },
    orderBy: [{ status: 'asc' }, { updatedAt: 'desc' }],
  });
}

export async function findMeetingDecisionsByStatuses(
  roomId: string,
  statuses: string[],
  take: number = 10
) {
  return prisma.meetingDecisionRecord.findMany({
    where: { roomId, status: { in: statuses } },
    orderBy: { updatedAt: 'desc' },
    take,
  });
}

export async function findRecentMeetingMessages(
  roomId: string,
  threadId?: string | null,
  take: number = 12
) {
  return prisma.meetingMessage.findMany({
    where: { roomId, ...(threadId ? { threadId } : {}) },
    orderBy: { createdAt: 'desc' },
    take,
  });
}

export async function findLatestDeliberationState(
  conversationId: string,
  status?: string
) {
  return prisma.deliberationState.findFirst({
    where: { conversationId, ...(status ? { status } : {}) },
    orderBy: { updatedAt: 'desc' },
  });
}

export async function findRequirementTraceItems(conversationId: string) {
  return prisma.requirementTraceItem.findMany({
    where: { conversationId },
    orderBy: { reqCode: 'asc' },
  });
}
