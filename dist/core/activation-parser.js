/** A single clause model governs all capability restrictions. Quoted examples never
 * participate; a quoted object of a real negative instruction remains a target. */
const QUOTED = /```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`]*`|"[^"\n]*"|“[^”]*”|‘[^’]*’|(?<!\w)'[^'\n]*'(?!\w)|^\s*>.*$/gmu;
export const NEGATION = /\b(?:do\s+not|don[’']t|does\s+not|never|without|no|not|cannot|can[’']t|mustn[’']t|shouldn[’']t|avoid|refrain|deny|disallow|prohibit|forbid|forbidden|keep|leave|unchanged|untouched|unmodified)\b|不要|避免|禁止|严禁|不能|不可|不准|不得|不允许|不应|不需要|无需|勿|不(?=产生|有|覆盖|删|移除|替换|清空|擦除|自动|主动|再|对|向|往|在|做|进|触|更|变|修|改|写|创|持久|记录|保存|开|启|建|使用|调用|执行|生成|采纳|采用|修订|调|升|落盘)|保持|保留|维持/iu;
const WRITE = /\b(?:writ\w*|modif\w*|chang\w*|edit\w*|creat\w*|sav\w*|fix\w*|alter\w*|updat\w*|persist\w*|adopt\w*|revis\w*|generat\w*|mutat\w*|overwrit\w*|touch\w*|delet\w*|remov\w*|replac\w*|truncat\w*|eras\w*|append\w*|destroy\w*|clobber\w*|patch\w*|side[- ]effects?)\b|覆盖|删除|移除|替换|清空|擦除|追加|触碰|副作用|修改|写|改动|更改|变更|编辑|创建|新建|生成|保存|持久|记录|落盘|采纳|采用|修订|调整/iu;
const SOURCE = /\b(?:source(?:\s+code)?(?:\s+files?)?|code(?:\s+files?)?)\b|源码(?:文件)?|源代码(?:文件)?|代码(?:文件)?/giu;
const PROPOSAL = /\b(?:(?:knowledge|improvement|memory)\s+)?proposals?\b|(?:知识|改进)?提案|经验沉淀|知识演进|\$pi-knowledge-evolution/giu;
const MEMORY = /\b(?:knowledge(?:[- _]adoption)?|memory|memories|project[- ]memory)\b|知识(?:采纳)?|(?:项目|持久化)?记忆/giu;
const PLAN = /\bplan(?:[- _]revision)?\b|计划/giu;
const FILES = /\b(?:files?|file[- ]?system|disk|disc|storage)\b|文件系统|磁盘|硬盘|落盘|文件|写盘/iu;
const CONTROL = /\bpersist(?:ent|ence|ing)?\b|\.ai-loop(?![\w.-])|持久(?:化)?(?:状态|闭环|loop)?|控制(?:状态|记录)/iu;
// There is no path-scoped write grant. Protecting these external targets must
// conservatively deny source writes, never discard the restriction. Only accept
// a complete bounded list: a familiar noun must not hide an unknown remainder.
const PROTECTED_TARGET = String.raw `(?:插件|全局配置|其他项目|\b(?:plugins?|global\s+(?:configuration|config|settings)|other\s+projects?)\b)`;
const HAS_PROTECTED_TARGET = new RegExp(PROTECTED_TARGET, "iu");
const PROTECTED_RESTRICTION = new RegExp(String.raw `^(?:(?:不要|不|禁止|不得)\s*(?:修改|改动|更改|编辑)|(?:do\s+not|don[’']t|never)\s+(?:modify|change|edit|touch))\s*(?:the\s+)?${PROTECTED_TARGET}(?:\s*(?:、|或|和|及|以及|,|\band\b|\bor\b)\s*(?:the\s+)?${PROTECTED_TARGET})*\s*$`, "iu");
// A comma does not end a denial's target list. Split only when the next
// fragment starts a fresh negative instruction; otherwise broader/unknown
// coordinated targets must remain in the same restriction for classification.
const RESTRICTION_COMMA = new RegExp(String.raw `，(?=\s*(?:${NEGATION.source}))|,(?=\s*(?:do\s+not|don[’']t|never|no\b|without))`, "iu");
// An explicit contrast permission starts a positive adoption instruction, not
// another target of the preceding denial. Bare "and/or adopt" stays negative.
const ADOPTION_PERMISSION_COMMA = /[，,](?=\s*(?:(?:但(?:是)?|而)(?:可以|允许)(?:自动|主动)?(?:采纳|采用)|but\s+(?:you\s+)?(?:may|can)\s+(?:automatically\s+)?adopt\b))/iu;
// Only a bounded coordinated predicate inherits the omitted knowledge object.
// Denying a proposal alone must never implicitly deny knowledge adoption.
const SHARED_ADOPTION_TARGET = /(?:知识提案\s*(?:[，,]?\s*(?:或|和|及|以及|也不)|、)\s*(?:自动|主动)?(?:采纳|采用)|\bknowledge\s+proposals?\s*,?\s+(?:or|and)\s+(?:automatically\s+)?adopt)\s*$/iu;
const EXAMPLE_CLAUSE = /^\s*(?:(?:for\s+)?examples?\b\s*[:：,]?|示例\s*[:：]?|例如\s*[:：，]?|引用\s*[:：]?)/iu;
const PASSIVE = /\b(?:unchanged|untouched|unmodified|read[- ]only|(?:not|never)\s+(?:be\s+)?\w+)\b|保持\s*(?:不变|原样|只读)|维持\s*(?:不变|原样|只读)/iu;
export function unquotedRequest(prompt) { return prompt.replace(QUOTED, " ").trim(); }
function targetText(prompt) {
    const prose = prompt.replace(/```[\s\S]*?```|~~~[\s\S]*?~~~|^\s*>.*$/gmu, " ");
    return prose.replace(QUOTED, (quoted, offset) => {
        const before = unquotedRequest(prose.slice(0, offset)).split(/[;；。!?！？]|\.(?=\s|$)/u).at(-1);
        const after = prose.slice(offset + quoted.length).split(/[;；。!?！？]/u)[0];
        const example = before.search(/\bexamples?\s*:|示例\s*[:：]?|例如|引用/iu);
        const negative = before.search(NEGATION);
        if ((negative >= 0 && negative > example) || (example < 0 && PASSIVE.test(after)))
            return quoted.slice(1, -1);
        return " ";
    });
}
export function parseRestrictions(prompt) {
    const denied = { source: false, files: false, control: false, proposal: false, adoption: false, revision: false, uncertain: false };
    const text = targetText(prompt);
    // Classify the complete sentence/semicolon clause before splitting coordinated
    // restrictions. Removing only its quoted object leaves a misleading negative
    // predicate (e.g. Example: "files" must not be modified).
    const clauses = text.split(/[;；。!?！？]|\.(?=\s|$)/u).flatMap(clause => EXAMPLE_CLAUSE.test(clause) ? []
        : clause.split(RESTRICTION_COMMA).flatMap(part => part.split(ADOPTION_PERMISSION_COMMA)));
    const instructionText = clauses.join("; ");
    const positive = [];
    for (const clause of clauses) {
        const at = clause.search(NEGATION);
        const sourceReadOnly = /\bread[- ]only\b|\breview\s+only\b|只读|只(?:做|进行)?(?:审查|审阅|查看)/iu.test(clause);
        if (sourceReadOnly)
            denied.source = true;
        if (at < 0) {
            positive.push(clause);
            continue;
        }
        positive.push(clause.slice(0, at));
        let negative = clause.slice(at);
        // In passive wording the target precedes negation.
        if (PASSIVE.test(clause) || /\b(?:must|should|shall|may|can|will)\s+not\s+be\b/iu.test(clause))
            negative = clause;
        let recognized = false;
        if (WRITE.test(negative) && HAS_PROTECTED_TARGET.test(negative)) {
            denied.source = true;
            if (PROTECTED_RESTRICTION.test(negative.trim()))
                recognized = true;
            else
                denied.uncertain = true;
        }
        const take = (pattern, key) => {
            const replaced = negative.replace(pattern, " ");
            if (replaced !== negative) {
                denied[key] = true;
                recognized = true;
                negative = replaced;
            }
        };
        const proposalClause = /proposal|提案|knowledge-evolution|知识演进/iu.test(negative);
        if (proposalClause && SHARED_ADOPTION_TARGET.test(negative))
            denied.adoption = true;
        take(PROPOSAL, "proposal");
        take(MEMORY, "adoption");
        take(PLAN, "revision");
        take(SOURCE, "source");
        if (FILES.test(negative)) {
            denied.files = true;
            recognized = true;
        }
        // A proposal destination or memory persistence does not deny Loop records.
        if ((!proposalClause || /\b(?:state|directory)\b|状态|目录/iu.test(negative)) && CONTROL.test(negative) && !(/memory|memor|记忆/iu.test(clause))) {
            denied.control = true;
            recognized = true;
        }
        if (!recognized && WRITE.test(negative)) {
            // A named non-control file is a bounded source restriction.
            if (/\b[\w.-]+\.(?:md|json|ts|js|py|cpp|h)\b/iu.test(negative))
                denied.source = true;
            else
                denied.uncertain = true;
        }
    }
    if (/session[- ]only|for this session only|仅(?:本次|当前)?会话/iu.test(instructionText))
        denied.control = true;
    if (/不落盘|禁止落盘|不得落盘|no\s+(?:disk|filesystem|file\s*system)\s+(?:writes?|changes?)/iu.test(instructionText))
        denied.files = true;
    return { ...denied, positive: positive.join("; "), text };
}
//# sourceMappingURL=activation-parser.js.map