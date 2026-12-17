const prerequisiteFacts = [
  {
    present: (bullet: string) => /AWS_PROFILE/.test(bullet) && /profile/i.test(bullet),
    problem: "Fix: the AWS deploy prerequisites must name an AWS CLI profile in AWS_PROFILE.",
  },
  {
    present: (bullet: string) => /bedrock/i.test(bullet) && /ap-southeast-2/.test(bullet) && /model/i.test(bullet),
    problem: "Fix: the AWS deploy prerequisites must name Bedrock model access in ap-southeast-2 for the configured models.",
  },
  {
    present: (bullet: string) => /generat/i.test(bullet) && /install/i.test(bullet) && /team/i.test(bullet),
    problem: "Fix: the AWS deploy prerequisites must say to generate the app, install it, and give it teams.",
  },
  {
    present: (bullet: string) => /push/i.test(bullet) && /git\.url/.test(bullet) && /git\.ref/.test(bullet),
    problem: "Fix: the AWS deploy prerequisites must say to push the app to git.url at git.ref.",
  },
] as const;

function sectionBody(markdown: string, heading: string): string | undefined {
  const start = markdown.indexOf(`## ${heading}`);
  if (start < 0) return undefined;
  const rest = markdown.slice(start + heading.length + 3);
  const next = rest.search(/\n## /);
  return next < 0 ? rest : rest.slice(0, next);
}

export function deployPrerequisiteProblems(markdown: string): string[] {
  const section = sectionBody(markdown, "What trio requires today");
  if (section === undefined) return ["Fix: document what trio requires today."];
  const bullet = section.split("\n").find((line) => line.startsWith("- **AWS deploy prerequisites."));
  if (bullet === undefined) return ["Fix: name the AWS deploy prerequisites before trio deploy aws."];
  if (!/before/i.test(bullet) || !/trio deploy aws/.test(bullet)) {
    return ["Fix: the AWS deploy prerequisites must say what is required before trio deploy aws."];
  }
  return prerequisiteFacts.filter((fact) => !fact.present(bullet)).map((fact) => fact.problem);
}
