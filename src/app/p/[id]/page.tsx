import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { db } from "@/lib/db";
import { currentUser, projectRole } from "@/lib/auth/server";
import { NoAccess } from "@/components/auth/NoAccess";
import { ProjectHome } from "@/components/home/ProjectHome";

export const dynamic = "force-dynamic";

export async function generateMetadata({ params }: PageProps<"/p/[id]">): Promise<Metadata> {
  const { id } = await params;
  const p = await (await db()).getProject(id);
  return { title: p ? `${p.name} — Redline` : "Redline", robots: { index: false, follow: false } };
}

export default async function ProjectPage({ params, searchParams }: PageProps<"/p/[id]">) {
  const { id } = await params;
  // ?merge=<page>: open the merge dialog for that page (links from the workspace)
  // ?merged=elsewhere|gone: a link to a merged page whose comments can't be followed from here;
  // ?merged=moved: a link to a page moved to a project the visitor isn't in
  const { merge, merged } = await searchParams;
  const user = await currentUser();
  if (!user) redirect(`/login?next=${encodeURIComponent(`/p/${id}${typeof merge === "string" ? `?merge=${encodeURIComponent(merge)}` : ""}`)}`);
  const d = await db();
  const project = await d.getProject(id);
  if (!project) notFound();
  const role = await projectRole(id, user);
  if (!role) return <NoAccess kind="project" email={user.email} />;
  return <ProjectHome id={id} mergeId={typeof merge === "string" ? merge : undefined} mergedNote={merged === "elsewhere" || merged === "gone" || merged === "moved" ? merged : undefined} />;
}
