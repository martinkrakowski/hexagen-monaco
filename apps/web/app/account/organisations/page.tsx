"use client";

import { OrganisationList } from "@/organisations/OrganisationList";
import { CreateOrganisationDialog } from "./CreateOrganisationDialog";

export default function OrganisationsRoute() {
  return <OrganisationList createDialog={CreateOrganisationDialog} />;
}
