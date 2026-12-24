import { OrganisationDetail } from "@/organisations/OrganisationDetail";

export default async function OrganisationRoute({
  params,
}: {
  params: Promise<{ orgId: string }>;
}) {
  const { orgId } = await params;
  return <OrganisationDetail key={orgId} orgId={orgId} />;
}
