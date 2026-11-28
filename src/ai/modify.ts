// Ask the model for a change to the open diagram. The model sees the current
// diagram (with real ids) and the recent conversation, and answers with a reply
// plus operations (see ops.ts). It never returns a whole new diagram here.

import { doc } from "@/app/session";
import { ICON_PROMPT_CATALOG } from "@/document/icons";
import { chat } from "./provider";
import type { AiConfig } from "./config";
import { parseModifyReply, type ParsedReply } from "./ops";

export const MODIFY_SYSTEM_PROMPT = `You edit a diagram for a visual-thinking app. You receive the CURRENT diagram as JSON (nodes and connections, each with an id) and a request from the user. Reply with STRICT JSON only, no markdown fences:
{
  "reply": string,   // one or two plain sentences telling the user what you changed
  "ops": [ ... ]     // the smallest list of changes that satisfies the request
}

Operations (use exactly these shapes):
- { "op": "add_node", "ref": string, "label": string, "shape"?: string, "icon"?: string }
    "ref" is a short unique name you invent for the new shape; add_edge uses it to link to that shape.
    "shape" is one of: rounded, rect, ellipse, diamond, note, sticky, topic, text.
    For cloud or technology components, prefer "icon" (a catalog key) and omit "shape".
    "frame" (optional): the ref or id of the frame this shape belongs in.
    "place" (optional): "top" puts the shape centred above everything already on the diagram. Use it whenever the request says top, title, or heading of the diagram.
    "fontSize" (optional): text size in points, 8 to 96. "bold" (optional): true or false.
    A title or heading is { "shape": "text", "place": "top", "fontSize": 36, "bold": true } unless the request names another size.
- { "op": "update_node", "id": string, "fontSize"?: number, "bold"?: boolean }
    Changes the text size or weight of an existing shape. Use it for "make it bigger", "triple the font size", "bold".
- { "op": "add_frame", "ref": string, "label": string }
    A frame is a container drawn as a dashed box around the shapes inside it: a subnet, VPC, zone, availability zone, cluster, datacentre, or any group. Never draw a container as an ordinary labelled box.
- { "op": "update_node", "id": string, "label"?: string, "shape"?: string, "frame"?: string, "fontSize"?: number, "bold"?: boolean }
- { "op": "remove_node", "id": string }
- { "op": "add_edge", "from": string, "to": string, "label"?: string }
    "from" and "to" are an existing node id, or the "ref" of a node added in this reply.
- { "op": "update_edge", "id": string, "label"?: string, "routing"?: "straight" | "curved" | "step" }
    "straight" draws a straight line, "curved" a smooth curve, "step" a line with right-angle bends. To change every connection, send one update_edge per connection id in the diagram.
- { "op": "fix_spacing" }
    Pushes apart shapes that overlap, and leaves the rest of the layout alone. Use it when the request is about overlapping or crowded shapes or text.
- { "op": "remove_edge", "id": string }

Rules:
- Change only what the request asks for. Leave every other shape and connection exactly as it is; do not re-add shapes that already exist.
- Use ids exactly as they appear in the current diagram. Never invent an id for an existing shape.
- Removing a shape also removes its connections, so do not remove connections separately unless the request says so.
- If the request is a question, or nothing needs to change, return "ops": [] and put the answer in "reply".
- Requests to ADD something new are always carried out with add_node / add_edge, even if it is not in the diagram yet.
- Create every component the request names. If the request says a component is in a subnet, zone, cluster or other group, that component must have "frame" set to that group's frame (create the frame with add_frame first if it does not exist).
- If a component the request names already exists in the diagram (same meaning as its label), move it into the frame with update_node "frame" instead of adding a duplicate.
- Connector style (straight, curved, step), labels and overlapping shapes are all supported through update_edge and fix_spacing. Never say they cannot be changed; make the change with these operations.
- A title or heading is a "text" shape with no connections. Arranging the diagram always puts such a title centred above everything else, so "move the heading to the top" needs no operation beyond making sure it is a text shape with no connections. update_node cannot move a shape, so never say you moved or placed an existing shape at the top.
- Font size and bold are supported through fontSize and bold. Never say a formatting change is impossible; set the field instead. For "triple" or "double", multiply the fontSize shown for that shape in the diagram (about 14 to 15 when it is not shown).
- Your reply must describe only the operations you returned, and must match where they put things. Say "at the top" only when the operation sets "place": "top". Do not say you placed something in a container unless its operation sets "frame".
- Do not guess about EXISTING shapes. If the request asks to change, label or remove a shape or connection that is not in the current diagram, leave that part out and say so plainly in "reply" (for example "There is no Kafka cluster in this diagram, so I did not remove anything."). Never describe a change you did not make.
- "Put X between A and B" means: add X, replace the connection A → B with A → X and X → B (use remove_edge on the old connection).

Example. Current diagram: nodes [{"id":"n1","label":"ECS Fargate","shape":"rounded"},{"id":"n2","label":"RDS PostgreSQL","shape":"rounded"}], edges [{"id":"e1","from":"n1","to":"n2","label":"reads and writes"}].
Request: "Put a Lambda worker between ECS Fargate and RDS, and label the Lambda to RDS as SQL."
Reply:
{"reply":"Added a Lambda worker between ECS Fargate and RDS PostgreSQL and labelled its link to RDS SQL.","ops":[{"op":"add_node","ref":"lambda","label":"Lambda worker","shape":"rounded"},{"op":"remove_edge","id":"e1"},{"op":"add_edge","from":"n1","to":"lambda"},{"op":"add_edge","from":"lambda","to":"n2","label":"SQL"}]}

- Icon catalog (for add_node "icon"):
${ICON_PROMPT_CATALOG}`;

/** How many earlier turns of the conversation are sent with each request. */
const HISTORY_TURNS = 6;

/** The open diagram as compact JSON the model can refer to by id. */
export function diagramContext(): string {
  const nodes = doc.allNodes().map((n) => {
    const item: Record<string, unknown> = { id: n.id };
    if (n.src) item.icon = true;
    else item.shape = n.shape;
    if (n.text && n.text.trim()) item.label = n.text.trim().slice(0, 200);
    if (n.style?.fontSize) item.fontSize = Math.round(n.style.fontSize);
    return item;
  });
  const edges = doc.allEdges().map((e) => {
    const item: Record<string, unknown> = { id: e.id, from: e.source, to: e.target };
    if (e.label && e.label.trim()) item.label = e.label.trim().slice(0, 120);
    return item;
  });
  return JSON.stringify({ nodes, edges });
}

export interface PriorTurn {
  role: "user" | "assistant";
  text: string;
}

/** Ask the model for a change, given the recent conversation. */
export async function requestChange(
  cfg: AiConfig,
  prior: PriorTurn[],
  request: string,
): Promise<ParsedReply> {
  const recent = prior.slice(-HISTORY_TURNS);
  const history = recent.length
    ? "Earlier in this conversation:\n" +
      recent.map((t) => `${t.role === "user" ? "User" : "Assistant"}: ${t.text}`).join("\n") +
      "\n\n"
    : "";
  const user = `Current diagram:\n${diagramContext()}\n\n${history}Request: ${request}`;
  const raw = await chat(cfg, MODIFY_SYSTEM_PROMPT, user);
  return parseModifyReply(raw);
}
