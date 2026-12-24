"use client";

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ComponentProps,
} from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useSession } from "next-auth/react";
import { Badge, Button } from "@hexagen/ui";
import { ProjectsShell } from "@/ProjectsShell";
import { useTenant } from "@/contexts/TenantContext";
import {
  HttpOrgsAdapter,
  type OrgRoster,
  type OrgsGatewayError,
} from "@/lib/adapters/http-orgs.adapter";
import type { OrgMembershipSummary } from "../../lib/platform";
import { ConfirmDialog } from "./components/ConfirmDialog";
import {
  DeleteOrganisationDialog,
  type DeleteRefusal,
} from "./components/DeleteOrganisationDialog";
import { InviteForm } from "./components/InviteForm";
import { RoleSelect } from "./components/RoleSelect";
import { ORG_ROLE_LABELS } from "./domain/role-labels";

const gateway = new HttpOrgsAdapter();

interface Loaded {
  org: OrgMembershipSummary;
  roster: OrgRoster;
}

type Confirmation = Pick<
  ComponentProps<typeof ConfirmDialog>,
  "title" | "description" | "confirmLabel"
> & { run: () => Promise<unknown> };

const documentsLost = (whose: "your" | "their") =>
  `This also ends ${whose} team memberships here and permanently deletes ${whose} editor workspaces, governance threads, brownfield drafts, canvas layouts and pending architecture proposals saved on the server for this organisation.`;

const formatDate = (iso: string) => new Date(iso).toLocaleDateString();

export function OrganisationDetail({ orgId }: { readonly orgId: string }) {
  const router = useRouter();
  const session = useSession();
  const { selectTenant, refresh } = useTenant();
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteRefusal, setDeleteRefusal] = useState<DeleteRefusal | null>(
    null,
  );
  const ticket = useRef(0);

  const load = useCallback(async () => {
    const mine = ++ticket.current;
    const [orgs, roster] = await Promise.all([
      gateway.listOrgs(),
      gateway.listMembers(orgId),
    ]);
    if (mine !== ticket.current) return;
    if (!orgs.success) {
      setLoadError(orgs.error.message);
      return;
    }
    const org = orgs.value.find((o) => o.id === orgId);
    if (!org) {
      setLoaded(null);
      setLoadError("You are not a member of this organisation.");
      return;
    }
    if (!roster.success) {
      setLoadError(roster.error.message);
      return;
    }
    setLoadError(null);
    setLoaded({ org, roster: roster.value });
  }, [orgId]);

  useEffect(() => {
    void load();
  }, [load]);

  const mutate = async (
    action: () => Promise<
      { success: true } | { success: false; error: OrgsGatewayError }
    >,
  ): Promise<boolean> => {
    setBusy(true);
    setError(null);
    setNotice(null);
    const result = await action();
    if (!result.success) setError(result.error.message);
    await Promise.all([load(), refresh()]);
    setBusy(false);
    setConfirmation(null);
    return result.success;
  };

  /** The organisation is gone for this user: fall back to the personal space. */
  const depart = async () => {
    ticket.current++;
    selectTenant(null);
    await refresh();
    router.push("/account/organisations");
  };

  const leave = async (userId: string) => {
    setBusy(true);
    setError(null);
    const result = await gateway.removeMember(orgId, userId);
    if (result.success) {
      await depart();
      return;
    }
    setError(result.error.message);
    await load();
    setBusy(false);
    setConfirmation(null);
  };

  const deleteOrganisation = async () => {
    setBusy(true);
    setDeleteRefusal(null);
    const result = await gateway.deleteOrg(orgId);
    if (result.success) {
      await depart();
      return;
    }
    setDeleteRefusal(result.error);
    await load();
    setBusy(false);
  };

  const backLink = (
    <Link href="/account/organisations" className="text-sm underline">
      All organisations
    </Link>
  );

  if (!loaded) {
    return (
      <ProjectsShell title="Organisation">
        <div className="p-4 space-y-3">
          {loadError ? (
            <p role="alert" className="text-sm text-destructive">
              {loadError}
            </p>
          ) : (
            <p role="status" className="text-sm text-muted-foreground">
              Loading…
            </p>
          )}
          {backLink}
        </div>
      </ProjectsShell>
    );
  }

  const { org, roster } = loaded;
  const isAdmin = org.role === "owner";
  const myId = session.data?.user?.sub;

  return (
    <ProjectsShell title={org.name}>
      <div className="p-4 space-y-8 max-w-3xl mx-auto">
        <div className="space-y-2">
          {backLink}
          <h1 className="text-2xl font-bold">{org.name}</h1>
          <p className="text-sm text-muted-foreground">
            Your role: {ORG_ROLE_LABELS[org.role]}
          </p>
          {(error ?? loadError) && (
            <p role="alert" className="text-sm text-destructive">
              {error ?? loadError}
            </p>
          )}
          {notice && (
            <p role="status" className="text-sm">
              {notice}
            </p>
          )}
        </div>

        <section aria-labelledby="members-heading" className="space-y-3">
          <h2 id="members-heading" className="text-lg font-semibold">
            Members
          </h2>
          <ul className="divide-y divide-border">
            {roster.members.map((member) => {
              const login = member.login ?? "Unknown GitHub login";
              const isMe = member.userId === myId;
              return (
                <li
                  key={member.userId}
                  className="flex flex-wrap items-center gap-2 py-2"
                >
                  <span className="flex-1 truncate font-medium">
                    {login}
                    {isMe && " (you)"}
                  </span>
                  <span className="text-sm text-muted-foreground">
                    Joined {formatDate(member.createdAt)}
                  </span>
                  {isAdmin ? (
                    <RoleSelect
                      label={`Role of ${login}`}
                      value={member.role}
                      disabled={busy}
                      onChange={(role) =>
                        setConfirmation({
                          title: `Change role of ${login}?`,
                          description:
                            isMe && role !== "owner"
                              ? "You will no longer be able to manage this organisation."
                              : role === "owner"
                                ? `${login} will be able to manage members and delete this organisation.`
                                : `${login} becomes ${ORG_ROLE_LABELS[role]}.`,
                          confirmLabel: "Change role",
                          run: () =>
                            mutate(() =>
                              gateway.changeRole(orgId, member.userId, role),
                            ),
                        })
                      }
                    />
                  ) : (
                    <Badge variant="outline">
                      {ORG_ROLE_LABELS[member.role]}
                    </Badge>
                  )}
                  {isAdmin && !isMe && (
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={busy}
                      aria-label={`Remove ${login}`}
                      onClick={() =>
                        setConfirmation({
                          title: `Remove ${login}?`,
                          description: `${login} loses access to this organisation and its projects. ${documentsLost("their")}`,
                          confirmLabel: "Remove member",
                          run: () =>
                            mutate(() =>
                              gateway.removeMember(orgId, member.userId),
                            ),
                        })
                      }
                    >
                      Remove
                    </Button>
                  )}
                </li>
              );
            })}
          </ul>
        </section>

        <section aria-labelledby="invites-heading" className="space-y-3">
          <h2 id="invites-heading" className="text-lg font-semibold">
            Pending invitations
          </h2>
          {roster.pendingInvites.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              No pending invitations.
            </p>
          ) : (
            <ul className="divide-y divide-border">
              {roster.pendingInvites.map((invite) => (
                <li
                  key={invite.githubLogin}
                  className="flex flex-wrap items-center gap-2 py-2"
                >
                  <span className="flex-1 truncate font-medium">
                    {invite.githubLogin}
                  </span>
                  <Badge variant="outline">
                    {ORG_ROLE_LABELS[invite.role]}
                  </Badge>
                  <span className="text-sm text-muted-foreground">
                    Expires {formatDate(invite.expiresAt)}
                  </span>
                  {isAdmin && (
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={busy}
                      aria-label={`Cancel invitation for ${invite.githubLogin}`}
                      onClick={() =>
                        setConfirmation({
                          title: "Cancel invitation?",
                          description: `${invite.githubLogin} will not join with this invitation.`,
                          confirmLabel: "Cancel invitation",
                          run: () =>
                            mutate(() =>
                              gateway.cancelInvite(orgId, invite.githubLogin),
                            ),
                        })
                      }
                    >
                      Cancel invitation
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          )}
          {isAdmin && (
            <InviteForm
              busy={busy}
              onInvite={async (githubLogin, role) => {
                const sent = await mutate(() =>
                  gateway.inviteMember(orgId, { githubLogin, role }),
                );
                if (sent) {
                  setNotice(
                    `Invited ${githubLogin}. They join the next time they sign in with GitHub.`,
                  );
                }
                return sent;
              }}
            />
          )}
        </section>

        <section className="flex flex-wrap gap-2 border-t border-border pt-4">
          {myId && (
            <Button
              variant="secondary"
              disabled={busy}
              onClick={() =>
                setConfirmation({
                  title: `Leave ${org.name}?`,
                  description: `You lose access to this organisation and its projects. ${documentsLost("your")}`,
                  confirmLabel: "Leave",
                  run: () => leave(myId),
                })
              }
            >
              Leave organisation
            </Button>
          )}
          {isAdmin && (
            <Button
              variant="secondary"
              disabled={busy}
              onClick={() => {
                setDeleteRefusal(null);
                setDeleting(true);
              }}
            >
              Delete organisation
            </Button>
          )}
        </section>
      </div>

      {confirmation && (
        <ConfirmDialog
          title={confirmation.title}
          description={confirmation.description}
          confirmLabel={confirmation.confirmLabel}
          busy={busy}
          onConfirm={() => void confirmation.run()}
          onClose={() => setConfirmation(null)}
        />
      )}
      {deleting && (
        <DeleteOrganisationDialog
          name={org.name}
          busy={busy}
          refusal={deleteRefusal}
          onDelete={() => void deleteOrganisation()}
          onShowProjects={() => selectTenant(orgId)}
          onClose={() => setDeleting(false)}
        />
      )}
    </ProjectsShell>
  );
}
