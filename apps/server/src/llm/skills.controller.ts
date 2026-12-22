import { Controller, Get, Post } from "@nestjs/common";
import { loadSkillCatalog, type SkillCatalog } from "./skill-loader";

function view(catalog: SkillCatalog): Record<string, unknown> {
  return {
    ok: catalog.errors.length === 0,
    root: catalog.root,
    source: catalog.source,
    routingSource: catalog.routingSource,
    counts: { skills: catalog.skills.length, workflows: catalog.workflows.length },
    skills: catalog.skills.map((skill) => ({
      id: skill.id,
      name: skill.name,
      description: skill.description,
      source: skill.source,
      sourceKind: skill.sourceKind,
      promptChars: skill.prompt.length,
    })),
    workflows: catalog.workflows,
    errors: catalog.errors,
    warnings: catalog.warnings,
  };
}

/** Diagnostic surface for the project skill loader and workflow routing table. */
@Controller("skills")
export class SkillsController {
  @Get()
  list(): Record<string, unknown> {
    return view(loadSkillCatalog());
  }

  @Post("reload")
  reload(): Record<string, unknown> {
    return view(loadSkillCatalog({ refresh: true }));
  }
}
