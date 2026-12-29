import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { MAX_BOARD_DETAIL_CHARS, type TeamRun } from "pi-rostrix";
import { Type } from "typebox";

const listParameters = Type.Object({
  workItemId: Type.Optional(Type.String({ description: "Filter by work item ID." })),
  cursor: Type.Optional(Type.Integer({ minimum: 1, description: "Last sequence from the previous page, excluded from this page." })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50, description: "Page size. Defaults to 20." })),
}, { additionalProperties: false });

const readParameters = Type.Object({
  ref: Type.String({ description: "Opaque detailRef returned by the board." }),
}, { additionalProperties: false });

const postDetailGuidance = `Full brief or report, up to ${MAX_BOARD_DETAIL_CHARS} characters. For longer content, summarize here and put shared artifact paths in refs when available.`;

const postParameters = Type.Object({
  summary: Type.String({ minLength: 1, maxLength: 500, description: "Short update shown on the board." }),
  detail: Type.Optional(Type.String({ maxLength: MAX_BOARD_DETAIL_CHARS, description: postDetailGuidance })),
  assign: Type.Optional(Type.Array(Type.String(), { description: "Member IDs that should act on this post. Omit for a passive update." })),
  targetFiles: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 500 }), { description: "Optional declared write-scope paths for a single assigned member; overlapping active scopes are rejected." })),
  workItemId: Type.Optional(Type.String({ description: "Related work item ID." })),
  track: Type.Optional(Type.Boolean({ description: "Create a tracked Work Item atomically with this single-member assignment." })),
  report: Type.Optional(Type.Union([Type.Literal("active"), Type.Literal("blocked"), Type.Literal("completed")], { description: "Report outcome for workItemId (owner or coordinator only). completed requires non-blank detail." })),
  replyTo: Type.Optional(Type.Integer({ minimum: 1, description: "Sequence of the post this replies to in this run." })),
  refs: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 250 }), { maxItems: 8, description: "Opaque evidence references." })),
}, { additionalProperties: false });

export function createTeamBoardTools(runOrGetter: TeamRun | (() => TeamRun), member: string) {
  const getRun = typeof runOrGetter === "function" ? runOrGetter : () => runOrGetter;
  return {
    list: {
      name: "team_board_list",
      label: "List team board posts",
      description: "List team board summaries newest first without opening details. Params: limit? (default 20), cursor? (sequence for older page), workItemId?.",
      parameters: listParameters,
      async execute(_toolCallId, { cursor, ...query }) {
        const posts = getRun().listPosts(cursor === undefined ? query : { ...query, before: cursor });
        return { content: [{ type: "text", text: JSON.stringify(posts) }], details: posts };
      },
    } satisfies ToolDefinition<typeof listParameters>,
    read: {
      name: "team_board_read",
      label: "Read team board detail",
      description: "Read the full detail of a team board post. Params: ref (required, opaque detailRef from a post or notification). Does not open evidence references.",
      parameters: readParameters,
      async execute(_toolCallId, { ref }) {
        const detail = getRun().readDetail(ref);
        if (detail === undefined) throw new Error("Unknown board detail reference");

        return { content: [{ type: "text", text: detail }], details: { ref } };
      },
    } satisfies ToolDefinition<typeof readParameters>,
    post: {
      name: "team_board_post",
      label: "Post to team board",
      exposure: "model-only",
      description: "Publish a team board post. Params: summary (required, short title), detail? (" + postDetailGuidance + "), assign? (string[] of member IDs like [\"researcher\"], [\"worker-1\", \"worker-2\"], or [\"coordinator\"]), targetFiles? (string[] declared write-scope paths for a single assigned member), workItemId? (related work item ID), track? (create a tracked Work Item atomically with a single-member assignment), report? (\"active\" | \"blocked\" | \"completed\" outcome for workItemId; owner or coordinator only; completed requires non-blank detail), replyTo? (post sequence), refs? (string[]).",
      parameters: postParameters,
      async execute(_toolCallId, input) {
        const post = getRun().post(member, input);
        return { content: [{ type: "text", text: JSON.stringify(post) }], details: post };
      },
    } satisfies ToolDefinition<typeof postParameters>,
  };
}
