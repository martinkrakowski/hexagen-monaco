"use client";

import { WorkspaceChrome } from "@/workspace-shell/WorkspaceChrome";

export default function OrganisationsLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return <WorkspaceChrome>{children}</WorkspaceChrome>;
}
