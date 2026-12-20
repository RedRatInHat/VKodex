import type { BridgeChat, OwnerAccess } from "./contracts.js";

export const membershipIssues = {
  lookup: "не удалось получить список участников из VK",
  audience: "состав беседы не подтверждён",
};
export type MembershipIssue = keyof typeof membershipIssues;

export class MembershipUnavailable extends Error {
  constructor(readonly reason: MembershipIssue) {
    super(membershipIssues[reason]);
  }

  get notice() { return "Проверка доступа — " + membershipIssues[this.reason] + "."; }
}

// Current registrations admit only a dedicated conversation with the owner
// and this community. Keep the member list inside the gateway boundary.
export async function checkSessionAudience(chat: Pick<BridgeChat, "pilotMembers">, access: OwnerAccess, peer: number) {
  if (!Number.isSafeInteger(peer) || peer <= 2_000_000_000) throw new MembershipUnavailable("audience");
  if (!chat.pilotMembers) throw new MembershipUnavailable("lookup");
  let members: readonly number[];
  try { members = await chat.pilotMembers(peer); }
  catch { throw new MembershipUnavailable("lookup"); }
  if (!Array.isArray(members) || members.length !== 2 || !members.includes(access.ownerId) || !members.includes(-access.groupId))
    throw new MembershipUnavailable("audience");
}
