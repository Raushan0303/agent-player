"""Repo map: what a codebase is, what it serves, and how each request is served.

Two layers:
  scan()  — instant, free, deterministic. File tree, stack (from manifests,
            compose files, env key *names*), HTTP endpoints from framework
            patterns (FastAPI/Flask/Django, Express/Hono/Nest/Next.js, Go,
            Spring, Rails), and a first guess at each handler's data path by
            reading the handler body (cache? database? external API?).
  trace   — a read-only Claude run (plan mode) that follows each handler into
            the service/repository layer and returns the real path with
            file:line evidence. Every evidence line is checked against disk.

The merged map is what the UI draws: client → service → endpoint → stores.
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import time
from pathlib import Path

IGNORE_DIRS = {".git", "node_modules", ".venv", "venv", "env", "__pycache__", "dist", "build", ".next", ".nuxt", "out", "target",
               ".turbo", ".cache", "coverage", ".pytest_cache", ".mypy_cache", "vendor", ".idea", ".vscode", ".agent-player", "site-packages"}
SRC_EXT = {".py", ".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs", ".go", ".java", ".kt", ".rb", ".php", ".rs", ".cs"}
TEXT_EXT = SRC_EXT | {".md", ".json", ".yml", ".yaml", ".toml", ".sql", ".html", ".css", ".scss", ".sh", ".txt", ".ini", ".cfg", ".env", ".prisma", ".graphql", ".vue", ".svelte"}
MAX_FILES = 8000
MAX_SRC_BYTES = 1_000_000
LANG = {".py": "Python", ".ts": "TypeScript", ".tsx": "TypeScript", ".js": "JavaScript", ".jsx": "JavaScript", ".mjs": "JavaScript", ".cjs": "JavaScript",
        ".go": "Go", ".java": "Java", ".kt": "Kotlin", ".rb": "Ruby", ".php": "PHP", ".rs": "Rust", ".cs": "C#", ".sql": "SQL",
        ".vue": "Vue", ".svelte": "Svelte", ".css": "CSS", ".scss": "CSS", ".html": "HTML", ".sh": "Shell", ".md": "Docs"}

# ---------------------------------------------------------------- stack detection
# (id, kind, label, regex over dependency names / compose images / env key names)
STACK = [
    ("redis", "cache", "Redis", r"\b(redis|ioredis|aioredis|redis-py|go-redis|upstash|valkey|bullmq|rq)\b"),
    ("memcached", "cache", "Memcached", r"\b(memcache|memcached|pymemcache|pylibmc)\b"),
    ("postgres", "db", "Postgres", r"\b(postgres|postgresql|psycopg2?|psycopg|asyncpg|pg|pgx|lib/pq|neon|@neondatabase)\b"),
    ("mysql", "db", "MySQL", r"\b(mysql|mysql2|pymysql|mysqlclient|mariadb|aiomysql)\b"),
    ("sqlite", "db", "SQLite", r"\b(sqlite3?|better-sqlite3|aiosqlite|libsql)\b"),
    ("mongo", "db", "MongoDB", r"\b(mongodb|mongoose|pymongo|motor|mongo)\b"),
    ("supabase", "db", "Supabase", r"\b(supabase|@supabase/supabase-js)\b"),
    ("firebase", "db", "Firebase", r"\b(firebase|firebase-admin|firestore)\b"),
    ("dynamodb", "db", "DynamoDB", r"\b(dynamodb|@aws-sdk/client-dynamodb|pynamodb)\b"),
    ("elastic", "search", "Elasticsearch", r"\b(elasticsearch|@elastic/elasticsearch|opensearch)\b"),
    ("s3", "storage", "S3", r"\b(@aws-sdk/client-s3|boto3|s3|minio|r2)\b"),
    ("kafka", "queue", "Kafka", r"\b(kafka|kafkajs|confluent-kafka|aiokafka)\b"),
    ("rabbit", "queue", "RabbitMQ", r"\b(amqplib|pika|aio-pika|rabbitmq|amqp)\b"),
    ("sqs", "queue", "SQS", r"\b(sqs|@aws-sdk/client-sqs)\b"),
    ("celery", "queue", "Celery", r"\bcelery\b"),
    ("bull", "queue", "BullMQ", r"\b(bull|bullmq|bee-queue)\b"),
    ("prisma", "orm", "Prisma", r"\b(prisma|@prisma/client)\b"),
    ("drizzle", "orm", "Drizzle", r"\bdrizzle-orm\b"),
    ("sqlalchemy", "orm", "SQLAlchemy", r"\b(sqlalchemy|sqlmodel)\b"),
    ("typeorm", "orm", "TypeORM", r"\b(typeorm|sequelize|knex|mikro-orm)\b"),
    ("django", "framework", "Django", r"\b(django|djangorestframework)\b"),
    ("fastapi", "framework", "FastAPI", r"\bfastapi\b"),
    ("flask", "framework", "Flask", r"\bflask\b"),
    ("express", "framework", "Express", r"\bexpress\b"),
    ("nest", "framework", "NestJS", r"@nestjs/core"),
    ("next", "framework", "Next.js", r"\bnext\b"),
    ("hono", "framework", "Hono", r"\bhono\b"),
    ("fastify", "framework", "Fastify", r"\bfastify\b"),
    ("gin", "framework", "Gin", r"gin-gonic/gin"),
    ("spring", "framework", "Spring", r"spring-boot"),
    ("rails", "framework", "Rails", r"\brails\b"),
    ("openai", "external", "OpenAI", r"\bopenai\b"),
    ("anthropic", "external", "Anthropic", r"\b(anthropic|@anthropic-ai/sdk)\b"),
    ("stripe", "external", "Stripe", r"\bstripe\b"),
    ("razorpay", "external", "Razorpay", r"\brazorpay\b"),
    ("twilio", "external", "Twilio", r"\btwilio\b"),
    ("sendgrid", "external", "Email", r"\b(sendgrid|nodemailer|resend|mailgun|postmark|ses)\b"),
]
ENV_HINTS = {"REDIS": "redis", "DATABASE_URL": "postgres", "POSTGRES": "postgres", "PG": "postgres", "MONGO": "mongo", "MYSQL": "mysql",
             "SUPABASE": "supabase", "S3": "s3", "AWS_BUCKET": "s3", "KAFKA": "kafka", "AMQP": "rabbit", "RABBIT": "rabbit", "OPENAI": "openai",
             "ANTHROPIC": "anthropic", "STRIPE": "stripe", "RAZORPAY": "razorpay", "ELASTIC": "elastic", "SQS": "sqs", "CELERY": "celery"}
MANIFESTS = ("package.json", "requirements.txt", "requirements-dev.txt", "pyproject.toml", "Pipfile", "go.mod", "Gemfile", "pom.xml",
             "build.gradle", "build.gradle.kts", "Cargo.toml", "composer.json")
COMPOSE = re.compile(r"(^|/)(docker-)?compose[\w.-]*\.ya?ml$")

# ---------------------------------------------------------------- handler body → data path
SIGNALS = [
    ("cache-read", re.compile(r"\b(redis|cache|rdb|kv)\w*\.(get|hget|hgetall|mget|exists|smembers|zrange\w*)\(|getOrSet|cache\.get\(|unstable_cache|@cache\b|@cached\b|lru_cache|cached\(|\bremember\(", re.I)),
    ("cache-write", re.compile(r"\b(redis|cache|rdb|kv)\w*\.(set|setex|hset|incr\w*|expire|del|delete|lpush|rpush|zadd|sadd|publish)\(|cache\.set\(|revalidate(Tag|Path)?\(", re.I)),
    ("db-write", re.compile(r"\.(create|createMany|insert\w*|update\w*|upsert|save|bulk_create|add|delete\w*|destroy|remove)\(|\bINSERT\s+INTO\b|\bUPDATE\s+\w+\s+SET\b|\bDELETE\s+FROM\b|session\.(add|commit|merge|delete)\(|\.commit\(\)")),
    ("db-read", re.compile(r"prisma\.\w+\.(find\w*|count|aggregate|groupBy)\(|\.(find|findOne|findMany|findFirst|findUnique|findById|findAll|aggregate|countDocuments|get_or_404|filter_by|filter|scalars|fetch\w*|first|all)\(|session\.(query|execute|get|scalar\w*)\(|\.objects\.|\bSELECT\b.+\bFROM\b|supabase\.from\(|\b(db|pool|conn|client|knex|sql)\.(query|execute|select|one|many|any)\(|\bselect\(\w")),
    ("external", re.compile(r"\bfetch\(|axios\.|\brequests\.(get|post|put|delete)|httpx\.|aiohttp|\.messages\.create|chat\.completions|openai\.|anthropic\.|stripe\.|razorpay|twilio|s3\.|boto3|sendMail|send_mail|\.send_email|\bgot\(")),
    ("queue", re.compile(r"\.delay\(|\.apply_async\(|enqueue\w*\(|\bqueue\.add\(|\.send_task\(|producer\.send|sqs\.|\bpublish\w*\(")),
    ("auth", re.compile(r"Depends\(\s*(get_current_\w*|auth\w*|require_\w*|verify\w*)|@login_required|requireAuth|isAuthenticated|authMiddleware|verifyToken|\bprotect\b|\bauthenticate\b|\bauthorize\b|jwt\.verify|@UseGuards|@PreAuthorize|current_user")),
]

# ---------------------------------------------------------------- route patterns
METHODS = "get|post|put|patch|delete|head|options|all"
PY_DECOR = re.compile(r"^\s*@(\w+)\.(get|post|put|patch|delete|head|options|route|api_route|websocket)\(\s*[rf]?[\"']([^\"']*)[\"']([^\n]*)", re.M)
PY_ROUTER = re.compile(r"^(\w+)\s*(?::\s*\w+)?\s*=\s*(?:APIRouter|Blueprint)\(([^\n]*)", re.M)
PY_PREFIX = re.compile(r"(?:prefix|url_prefix)\s*=\s*[\"']([^\"']*)[\"']")
PY_INCLUDE = re.compile(r"(?:include_router|register_blueprint)\(\s*([\w.]+)([^\n)]*)")
PY_IMPORT = re.compile(r"^\s*from\s+([\w.]+)\s+import\s+([^\n#]+)", re.M)
DJ_PATH = re.compile(r"\b(?:re_)?path\(\s*r?[\"']([^\"']*)[\"']\s*,\s*([\w.]+)")
JS_ROUTE = re.compile(r"\b(\w+)\.(" + METHODS + r")\(\s*[`\"']([^`\"']+)[`\"']")
JS_CHAIN = re.compile(r"\b(\w+)\.route\(\s*[`\"']([^`\"']+)[`\"']\s*\)((?:\s*\.(?:" + METHODS + r")\()+)")
JS_USE = re.compile(r"\b(\w+)\.(?:use|route)\(\s*[`\"']([^`\"']+)[`\"']\s*,\s*(?:[\w.]+\s*,\s*)*([\w]+)\s*[,)]")
JS_IMPORT = re.compile(r"import\s+(?:(\w+)|\{([^}]*)\})\s+from\s+[\"'](\.[^\"']+)[\"']|(?:const|let|var)\s+(\w+)\s*=\s*require\(\s*[\"'](\.[^\"']+)[\"']\s*\)")
NEST_CTRL = re.compile(r"@Controller\(\s*(?:[\"']([^\"']*)[\"'])?")
NEST_ROUTE = re.compile(r"@(Get|Post|Put|Patch|Delete|All)\(\s*(?:[\"']([^\"']*)[\"'])?\s*\)")
NEXT_EXPORT = re.compile(r"export\s+(?:async\s+)?(?:function\s+|const\s+)(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b")
GO_ROUTE = re.compile(r"\.(GET|POST|PUT|PATCH|DELETE|Get|Post|Put|Patch|Delete|Handle|HandleFunc)\(\s*\"([^\"]+)\"")
SPRING_CLS = re.compile(r"@RequestMapping\(\s*(?:value\s*=\s*|path\s*=\s*)?\"([^\"]*)\"")
SPRING_ROUTE = re.compile(r"@(Get|Post|Put|Patch|Delete|Request)Mapping\(\s*(?:value\s*=\s*|path\s*=\s*)?(?:\"([^\"]*)\")?")
RAILS_ROUTE = re.compile(r"^\s*(get|post|put|patch|delete)\s+[\"']([^\"']+)[\"']", re.M)
RAILS_RES = re.compile(r"^\s*resources?\s+:(\w+)", re.M)
JS_NOT_ROUTER = {"axios", "fetch", "http", "https", "request", "superagent", "got", "ky", "api_client", "client", "map", "cache", "redis", "params",
                 "headers", "searchParams", "formData", "store", "localStorage", "sessionStorage", "Object", "Reflect", "window", "document",
                 "process", "this", "res", "req", "response", "test", "it", "describe", "supertest", "agent", "mock", "jest", "vi", "cy", "page",
                 "storage", "url", "query", "router_push", "history", "location", "searchParams", "config", "env", "settings", "props", "state", "ctx", "c", "e"}


def _run(args, cwd, timeout=5) -> str:
    try:
        return subprocess.run(args, cwd=cwd, capture_output=True, text=True, timeout=timeout).stdout
    except (OSError, subprocess.SubprocessError):
        return ""


def git_info(cwd: str) -> dict:
    head = _run(["git", "rev-parse", "--short", "HEAD"], cwd).strip()
    if not head:
        return dict(git=False)
    branch = _run(["git", "rev-parse", "--abbrev-ref", "HEAD"], cwd).strip()
    dirty = [l[3:].strip() for l in _run(["git", "status", "--porcelain"], cwd).splitlines() if l.strip()]
    return dict(git=True, head=head, branch=branch, dirty=len(dirty))


def changed_since(cwd: str, head: str | None) -> list[str]:
    """Files changed (committed or not) since the traced commit, relative to cwd."""
    if not head:
        return []
    out = _run(["git", "diff", "--name-only", "--relative", head], cwd) + _run(["git", "ls-files", "-o", "--exclude-standard"], cwd)
    return sorted({l.strip() for l in out.splitlines() if l.strip()})


def list_files(cwd: str) -> list[str]:
    out = _run(["git", "ls-files", "-co", "--exclude-standard"], cwd, timeout=10)
    if out:
        files = [f for f in out.splitlines() if f and not any(p in IGNORE_DIRS for p in f.split("/")[:-1])]
        return files[:MAX_FILES]
    files: list[str] = []
    for root, dirs, names in os.walk(cwd):
        dirs[:] = sorted(d for d in dirs if d not in IGNORE_DIRS and not d.startswith("."))
        rel = os.path.relpath(root, cwd)
        for n in sorted(names):
            files.append(n if rel == "." else f"{rel}/{n}")
            if len(files) >= MAX_FILES:
                return files
    return files


def _read(cwd: str, rel: str, limit: int = MAX_SRC_BYTES) -> str | None:
    p = Path(cwd, rel)
    try:
        if p.stat().st_size > limit:
            return None
        return p.read_text(errors="replace")
    except OSError:
        return None


def _join(*parts: str) -> str:
    out = "/".join(p.strip("/") for p in parts if p and p.strip("/"))
    return "/" + out if out else "/"


def _norm(path: str) -> str:
    """/users/{id} ≡ /users/:id ≡ /users/<int:id> ≡ /users/[id] — for matching static vs traced."""
    p = re.sub(r"\{[^}]+\}|<[^>]+>|:\w+|\[\.{0,3}[^\]]+\]", ":p", path.lower())
    return re.sub(r"/+", "/", p).rstrip("/") or "/"


# ---------------------------------------------------------------- the scan
class Scanner:
    def __init__(self, cwd: str):
        self.cwd = cwd
        self.files = list_files(cwd)
        self.fileset = set(self.files)
        self.text: dict[str, str] = {}

    def src(self, rel: str) -> str:
        if rel not in self.text:
            self.text[rel] = _read(self.cwd, rel) or ""
        return self.text[rel]

    # -- tree + languages
    def tree(self) -> tuple[list, dict, int]:
        rows, langs, total = [], {}, 0
        for f in self.files:
            ext = os.path.splitext(f)[1].lower()
            try:
                size = os.path.getsize(os.path.join(self.cwd, f))
            except OSError:
                continue
            lines = 0
            if ext in TEXT_EXT and size < 2_000_000:
                try:
                    with open(os.path.join(self.cwd, f), "rb") as fh:
                        lines = fh.read().count(b"\n")
                except OSError:
                    pass
            rows.append([f, lines, size])
            if ext in LANG and lines:
                langs[LANG[ext]] = langs.get(LANG[ext], 0) + lines
                total += lines
        return rows, dict(sorted(langs.items(), key=lambda kv: -kv[1])), total

    # -- stack
    def stack(self) -> list[dict]:
        found: dict[str, dict] = {}

        def hit(sid: str, where: str):
            meta = next((s for s in STACK if s[0] == sid), None)
            if meta and sid not in found:
                found[sid] = dict(id=sid, kind=meta[1], label=meta[2], evidence=where)

        for f in self.files:
            name = f.rsplit("/", 1)[-1]
            if name in MANIFESTS or COMPOSE.search(f):
                text = self.src(f)
                if name == "package.json":
                    try:
                        pj = json.loads(text)
                        text = " ".join(list(pj.get("dependencies", {})) + list(pj.get("devDependencies", {})))
                    except ValueError:
                        pass
                low = text.lower()
                for sid, _, _, rx in STACK:
                    if re.search(rx, low):
                        hit(sid, f)
            elif name.startswith(".env") and name != ".env.local.secret":
                for line in self.src(f).splitlines():  # key names only; values never leave disk
                    key = line.split("=", 1)[0].strip().upper()
                    for frag, sid in ENV_HINTS.items():
                        if frag in key:
                            hit(sid, f"{f} ({key})")
        if "next" in found and not any(f.startswith(("app/", "src/app/", "pages/", "src/pages/")) for f in self.files):
            found.pop("next")
        return list(found.values())

    # -- endpoints
    def endpoints(self) -> list[dict]:
        eps: list[dict] = []
        src_files = [f for f in self.files if os.path.splitext(f)[1].lower() in SRC_EXT and not re.search(r"(^|/)(tests?|__tests__|spec|e2e|migrations|scripts)/|\.(test|spec)\.\w+$|_test\.\w+$", f)]
        py_prefix = self._python_prefixes([f for f in src_files if f.endswith(".py")])
        js_prefix = self._js_prefixes([f for f in src_files if f.endswith((".js", ".ts", ".mjs", ".cjs", ".jsx", ".tsx"))])
        for f in src_files:
            ext = os.path.splitext(f)[1].lower()
            text = self.src(f)
            if not text:
                continue
            if ext == ".py":
                eps += self._py(f, text, py_prefix)
            elif ext in (".js", ".ts", ".mjs", ".cjs", ".jsx", ".tsx"):
                eps += self._js(f, text, js_prefix)
            elif ext == ".go":
                for m in GO_ROUTE.finditer(text):
                    meth, path = m.group(1).upper(), m.group(2)
                    if meth in ("HANDLE", "HANDLEFUNC"):
                        sp = path.split(" ", 1)
                        meth, path = (sp[0], sp[1]) if len(sp) == 2 and sp[0].isupper() else ("ANY", path)
                    if path.startswith("/"):
                        eps.append(self._ep(meth, path, f, text, m.start(), "Go"))
            elif ext in (".java", ".kt"):
                cls = SPRING_CLS.search(text)
                base = cls.group(1) if cls else ""
                for m in SPRING_ROUTE.finditer(text):
                    if cls and m.start() == cls.start():
                        continue
                    meth = {"Request": "ANY"}.get(m.group(1), m.group(1).upper())
                    eps.append(self._ep(meth, _join(base, m.group(2) or ""), f, text, m.start(), "Spring"))
            elif f.endswith("config/routes.rb"):
                for m in RAILS_ROUTE.finditer(text):
                    eps.append(self._ep(m.group(1).upper(), _join(m.group(2)), f, text, m.start(), "Rails"))
                for m in RAILS_RES.finditer(text):
                    eps.append(self._ep("CRUD", _join(m.group(1)), f, text, m.start(), "Rails"))
        # de-dup (same method+path+file)
        seen, out = set(), []
        for e in eps:
            k = (e["method"], e["path"], e["file"])
            if k not in seen:
                seen.add(k)
                out.append(e)
        return out

    def _python_prefixes(self, files: list[str]) -> dict[tuple[str, str], str]:
        """(file, router var) → prefix from include_router(x, prefix=…) where x was imported from that file."""
        out: dict[tuple[str, str], str] = {}
        for f in files:
            text = self.src(f)
            if "include_router" not in text and "register_blueprint" not in text:
                continue
            imports: dict[str, tuple[str, str]] = {}
            for m in PY_IMPORT.finditer(text):
                mod = m.group(1)
                for part in m.group(2).strip("() ").split(","):
                    bits = part.strip().split(" as ")
                    if bits[0].strip():
                        imports[(bits[1] if len(bits) > 1 else bits[0]).strip()] = (mod, bits[0].strip())
            for m in PY_INCLUDE.finditer(text):
                name, rest = m.group(1), m.group(2)
                pm = PY_PREFIX.search(rest)
                if not pm:
                    continue
                head = name.split(".")[0]
                if head in imports:
                    mod, obj = imports[head]
                    var = name.split(".", 1)[1] if "." in name else obj
                    target = (mod + "." + obj) if "." in name else mod
                    for cand in (target.replace(".", "/") + ".py", mod.replace(".", "/") + ".py", target.replace(".", "/") + "/__init__.py"):
                        hitf = next((x for x in files if x == cand or x.endswith("/" + cand)), None)
                        if hitf:
                            out[(hitf, var if "." in name else obj)] = pm.group(1)
                            break
        return out

    def _py(self, f: str, text: str, mounts: dict) -> list[dict]:
        out = []
        local = {m.group(1): (PY_PREFIX.search(m.group(2)).group(1) if PY_PREFIX.search(m.group(2)) else "") for m in PY_ROUTER.finditer(text)}
        fw = "Flask" if "Blueprint" in text or "Flask(" in text else "FastAPI"
        for m in PY_DECOR.finditer(text):
            var, kind, path, rest = m.groups()
            if var in ("pytest", "mock", "patch", "property", "staticmethod", "classmethod"):
                continue
            if kind in ("route", "api_route"):
                mm = re.search(r"methods\s*=\s*\[([^\]]*)\]", rest)
                meths = [x.strip(" '\"").upper() for x in mm.group(1).split(",")] if mm else ["GET"]
            else:
                meths = ["WS" if kind == "websocket" else kind.upper()]
            full = _join(mounts.get((f, var), ""), local.get(var, ""), path)
            for meth in meths:
                out.append(self._ep(meth, full, f, text, m.start(), fw))
        if f.endswith("urls.py") and "urlpatterns" in text:
            for m in DJ_PATH.finditer(text):
                out.append(self._ep("ANY", _join(m.group(1)), f, text, m.start(), "Django"))
        return out

    def _resolve_js(self, base: str, spec: str) -> str | None:
        p = os.path.normpath(os.path.join(os.path.dirname(base), spec)).replace(os.sep, "/")
        p = re.sub(r"\.js$", "", p) if not p.endswith((".ts", ".tsx")) else p
        for cand in (p, p + ".ts", p + ".js", p + ".tsx", p + ".mjs", p + "/index.ts", p + "/index.js"):
            if cand in self.fileset:
                return cand
        return None

    def _js_prefixes(self, files: list[str]) -> dict[str, str]:
        """router file → mount prefix, from app.use('/api/x', xRouter) + its import."""
        out: dict[str, str] = {}
        for f in files:
            text = self.src(f)
            if ".use(" not in text and ".route(" not in text:
                continue
            imports: dict[str, str] = {}
            for m in JS_IMPORT.finditer(text):
                if m.group(1) or m.group(2):
                    for name in ([m.group(1)] if m.group(1) else [x.split(" as ")[-1].strip() for x in m.group(2).split(",")]):
                        if name:
                            imports[name] = m.group(3)
                else:
                    imports[m.group(4)] = m.group(5)
            for m in JS_USE.finditer(text):
                prefix, name = m.group(2), m.group(3)
                if name in imports:
                    target = self._resolve_js(f, imports[name])
                    if target:
                        out[target] = _join(out.get(f, ""), prefix)
        return out

    def _js(self, f: str, text: str, mounts: dict) -> list[dict]:
        out = []
        m = re.search(r"(?:^|/)(?:src/)?app/(.*)/route\.(?:t|j)sx?$", f) or re.search(r"(?:^|/)(?:src/)?app/route\.(?:t|j)sx?$", f)
        if m:
            segs = [s for s in (m.group(1) if m.groups() else "").split("/") if s and not (s.startswith("(") and s.endswith(")")) and not s.startswith("@")]
            path = _join(*[re.sub(r"^\[\.\.\.(\w+)\]$", r"*\1", re.sub(r"^\[(\w+)\]$", r":\1", s)) for s in segs])
            for e in NEXT_EXPORT.finditer(text):
                out.append(self._ep(e.group(1), path, f, text, e.start(), "Next.js"))
            return out
        m = re.search(r"(?:^|/)(?:src/)?pages/api/(.+)\.(?:t|j)sx?$", f)
        if m:
            path = _join("api", re.sub(r"/index$", "", m.group(1)))
            path = re.sub(r"\[(\w+)\]", r":\1", path)
            return [self._ep("ANY", path, f, text, 0, "Next.js")]
        m = re.search(r"(?:^|/)supabase/functions/([\w-]+)/index\.ts$", f)
        if m:
            return [self._ep("ANY", f"/functions/v1/{m.group(1)}", f, text, 0, "Supabase")]
        prefix = mounts.get(f, "")
        if "@Controller" in text:
            cm = NEST_CTRL.search(text)
            base = (cm.group(1) or "") if cm else ""
            for e in NEST_ROUTE.finditer(text):
                out.append(self._ep(e.group(1).upper(), _join(base, e.group(2) or ""), f, text, e.start(), "NestJS"))
            return out
        for e in JS_ROUTE.finditer(text):
            obj, meth, path = e.groups()
            if obj in JS_NOT_ROUTER or obj.lower() in JS_NOT_ROUTER or not path.startswith("/") or path.startswith("//"):
                continue
            if "." in path.rsplit("/", 1)[-1] and not path.endswith(".json"):
                continue  # "/logo.png" style asset fetches
            out.append(self._ep("ANY" if meth == "all" else meth.upper(), _join(prefix, path), f, text, e.start(), "Express"))
        for e in JS_CHAIN.finditer(text):
            for meth in re.findall(METHODS, e.group(3)):
                out.append(self._ep(meth.upper(), _join(prefix, e.group(2)), f, text, e.start(), "Express"))
        return out

    # -- one endpoint + a static read of its handler body
    def _ep(self, method: str, path: str, f: str, text: str, pos: int, fw: str) -> dict:
        line = text.count("\n", 0, pos) + 1
        lines = text.splitlines()
        body, end = self._body(lines, line - 1)
        flow, auth = [], False
        for kind, rx in SIGNALS:
            for k, l in enumerate(body):
                if rx.search(l):
                    if kind == "auth":
                        auth = True
                        break
                    flow.append(dict(kind=kind, what=l.strip()[:120], where=f"{f}:{line + k}"))
                    break
        flow.sort(key=lambda s: int(s["where"].rsplit(":", 1)[1]))
        name = None
        for l in body[:6]:
            nm = re.search(r"(?:async\s+)?(?:def|function)\s+(\w+)|const\s+(\w+)\s*=", l)
            if nm:
                name = nm.group(1) or nm.group(2)
                break
        return dict(method=method, path=path, file=f, line=line, end=end, handler=name, framework=fw, auth=auth,
                    flow=flow, strategy=strategy_of(flow), source="static")

    @staticmethod
    def _body(lines: list[str], i: int) -> tuple[list[str], int]:
        """Handler body: from the route line until the next route/def at the same or lower indent (≤ 80 lines)."""
        start_ind = len(lines[i]) - len(lines[i].lstrip()) if i < len(lines) else 0
        out = [lines[i]] if i < len(lines) else []
        seen_def = False
        for j in range(i + 1, min(len(lines), i + 80)):
            l = lines[j]
            s = l.strip()
            ind = len(l) - len(l.lstrip())
            if s and ind <= start_ind and j > i + 1:
                if re.match(r"(@\w|def |async def |class |router\.|app\.|export |func |\w+\.(get|post|put|patch|delete)\()", s) and seen_def:
                    return out, j
                if re.match(r"(@\w)", s) and not seen_def:
                    pass
            if re.match(r"\s*(async\s+)?def |\s*(export\s+)?(async\s+)?function|=>", l):
                seen_def = True
            out.append(l)
        return out, min(len(lines), i + 80)


def strategy_of(flow: list[dict]) -> str:
    kinds = {s["kind"] for s in flow}
    cache = bool(kinds & {"cache-read"})
    db = bool(kinds & {"db-read", "db-write"})
    if cache and db:
        return "cache-first"
    if cache:
        return "cache-only"
    if "db-write" in kinds:
        return "db-write"
    if db:
        return "db-every-time"
    if "external" in kinds:
        return "external"
    if "queue" in kinds:
        return "queue"
    return "compute"


def _service_of(files: list[str], f: str) -> str:
    """Nearest folder with a manifest (package root), else the top folder, else '.'."""
    parts = f.split("/")[:-1]
    for k in range(len(parts), 0, -1):
        d = "/".join(parts[:k])
        if any(f"{d}/{m}" in files for m in MANIFESTS):
            return d
    return "."


def scan(cwd: str) -> dict:
    t0 = time.time()
    s = Scanner(cwd)
    tree, langs, total = s.tree()
    stack = s.stack()
    eps = s.endpoints()
    fileset = s.fileset
    for e in eps:
        e["service"] = _service_of(fileset, e["file"])
    return dict(cwd=cwd, name=os.path.basename(cwd.rstrip("/")), tree=tree, langs=langs, lines=total, stack=stack,
                endpoints=eps, scannedIn=round(time.time() - t0, 2), **git_info(cwd))


# ---------------------------------------------------------------- the trace (Claude, read-only)
TRACE_PROMPT = """Map how this codebase serves requests. You are in plan mode: read code, change nothing.

A fast static scan already found these entry points (method path → handler file:line). It may have missed some, mis-mounted some, or listed dead ones; correct it.
{seed}

Detected stack: {stack}

For every HTTP/RPC/websocket endpoint (and every worker/cron/queue consumer that is a real entry point), follow the handler into the service/repository/util layers until you reach the real I/O: cache (Redis/in-memory/HTTP cache headers), database (which one, read or write, which table/model), external APIs, queues, files. Note cache keys and TTLs when present. Be concrete; cite file:line for every step. Read efficiently: start from routers, then the shared service/repository/cache modules once, not per endpoint. Use subagents for broad searches if the repo is large.

Return ONLY one JSON object, no prose, in this exact shape:
{{
  "summary": "2-3 sentences: what this codebase provides and to whom",
  "services": [{{"id": "short-id", "name": "Human name", "kind": "http-api|web|worker|cron|cli|library", "root": "folder", "framework": "...", "entry": "file:line", "port": null, "provides": "one line"}}],
  "stores": [{{"id": "redis|postgres|...", "kind": "cache|db|search|storage|queue|external|memory|file", "name": "Redis", "usedFor": "one line", "evidence": "file:line"}}],
  "endpoints": [{{
    "service": "service id", "method": "GET", "path": "/full/path/with/:params", "handler": "file:line", "summary": "what it does, one line",
    "auth": "none|jwt|session|api-key|...",
    "strategy": "cache-first|cache-only|db-every-time|db-write|external|queue|compute|static",
    "cache": {{"store": "redis", "key": "user:{{id}}", "ttl": "300s", "invalidatedBy": "PUT /users/:id"}} or null,
    "flow": [{{"kind": "middleware|cache-read|cache-write|db-read|db-write|external|queue|compute|response", "store": "store id or null", "what": "short, concrete", "where": "file:line", "when": "always|hit|miss|error"}}],
    "risks": ["short concrete issue, e.g. N+1 query, no cache on hot read, cache never invalidated, no auth"]
  }}],
  "skipped": "endpoints you did not trace (if more than 80), or empty"
}}
Cover at most 80 endpoints; prefer the ones real users hit. Paths must include router/mount prefixes."""


def seed_text(sc: dict, limit: int = 140) -> str:
    rows = [f"- {e['method']} {e['path']} → {e['file']}:{e['line']}" for e in sc["endpoints"][:limit]]
    if len(sc["endpoints"]) > limit:
        rows.append(f"- … and {len(sc['endpoints']) - limit} more")
    return "\n".join(rows) or "- (none found: look for entry points yourself; this may not be an HTTP service)"


def trace_prompt(sc: dict) -> str:
    stack = ", ".join(f"{x['label']} ({x['kind']})" for x in sc["stack"]) or "unknown"
    return TRACE_PROMPT.format(seed=seed_text(sc), stack=stack)


def verify(cwd: str, ref: str | None) -> bool:
    """Is 'file:line' real? (file under cwd, line within the file)"""
    if not ref or ":" not in ref:
        return False
    f, _, ln = ref.rpartition(":")
    ln = re.match(r"\d+", ln)
    p = Path(cwd, f.strip())
    try:
        p.resolve().relative_to(Path(cwd).resolve())
        n = p.read_bytes().count(b"\n") + 1
    except (OSError, ValueError):
        return False
    return bool(ln) and 1 <= int(ln.group(0)) <= n


def merge(sc: dict, traced: dict | None) -> dict:
    """One map for the UI. Traced endpoints win; static ones the trace didn't mention stay, marked 'static'."""
    cwd = sc["cwd"]
    stack = {x["id"]: x for x in sc["stack"]}
    stores: dict[str, dict] = {}
    services: dict[str, dict] = {}
    endpoints: list[dict] = []
    if traced:
        for st in traced.get("stores") or []:
            sid = str(st.get("id") or st.get("name") or "store").lower()
            stores[sid] = dict(id=sid, kind=st.get("kind") or "db", name=st.get("name") or sid, usedFor=st.get("usedFor") or "",
                               evidence=st.get("evidence"), ok=verify(cwd, st.get("evidence")), source="traced")
        for sv in traced.get("services") or []:
            sid = str(sv.get("id") or sv.get("name") or "app")
            services[sid] = dict(id=sid, name=sv.get("name") or sid, kind=sv.get("kind") or "http-api", root=sv.get("root") or ".",
                                 framework=sv.get("framework") or "", entry=sv.get("entry"), port=sv.get("port"), provides=sv.get("provides") or "", source="traced")
        for e in traced.get("endpoints") or []:
            flow = []
            for s in e.get("flow") or []:
                flow.append(dict(kind=s.get("kind") or "compute", store=(str(s["store"]).lower() if s.get("store") else None), what=s.get("what") or "",
                                 where=s.get("where"), when=s.get("when") or "always", ok=verify(cwd, s.get("where"))))
            h = e.get("handler")
            endpoints.append(dict(method=(e.get("method") or "ANY").upper(), path=e.get("path") or "/", service=str(e.get("service") or next(iter(services), "app")),
                                  handler=h, ok=verify(cwd, h), summary=e.get("summary") or "", auth=e.get("auth") or "", strategy=e.get("strategy") or strategy_of(flow),
                                  cache=e.get("cache"), flow=flow, risks=e.get("risks") or [], source="traced"))
    traced_keys = {(e["method"], _norm(e["path"])) for e in endpoints}
    for e in sc["endpoints"]:
        if (e["method"], _norm(e["path"])) in traced_keys or ("ANY", _norm(e["path"])) in traced_keys:
            continue
        svc = e["service"]
        if traced:
            # attach to the traced service whose root contains this file, else keep the folder name
            match = next((s for s in services.values() if s["root"] not in ("", ".") and e["file"].startswith(s["root"].rstrip("/") + "/")), None)
            svc = match["id"] if match else (next(iter(services)) if len(services) == 1 else svc)
        flow = [dict(kind=s["kind"], store=_store_for(s["kind"], stack), what=s["what"], where=s["where"], when="always", ok=True) for s in e["flow"]]
        endpoints.append(dict(method=e["method"], path=e["path"], service=svc, handler=f"{e['file']}:{e['line']}", ok=True, summary="",
                              auth="yes" if e["auth"] else "", strategy=e["strategy"], cache=None, flow=flow, risks=[], source="static", framework=e["framework"]))
    for e in endpoints:
        if e["service"] not in services:
            services[e["service"]] = dict(id=e["service"], name=sc["name"] if e["service"] == "." else e["service"].split("/")[-1], kind="http-api",
                                          root=e["service"], framework=e.get("framework", ""), entry=None, port=None, provides="", source="static")
        for s in e["flow"]:
            if s.get("store") and s["store"] not in stores:
                meta = stack.get(s["store"])
                stores[s["store"]] = dict(id=s["store"], kind=_kind_of(s["kind"]), name=meta["label"] if meta else s["store"].title(),
                                          usedFor="", evidence=meta["evidence"] if meta else None, ok=True, source="static")
    # stack items that are infra but no endpoint touched (still worth seeing)
    for x in sc["stack"]:
        if x["kind"] in ("cache", "db", "queue", "search", "storage") and x["id"] not in stores and not any(st["kind"] == x["kind"] and st["name"].lower().startswith(x["label"].lower()[:4]) for st in stores.values()):
            stores[x["id"]] = dict(id=x["id"], kind=x["kind"], name=x["label"], usedFor="detected in " + x["evidence"], evidence=None, ok=True, source="static", idle=True)
    method_rank = {"GET": 0, "POST": 1, "PUT": 2, "PATCH": 3, "DELETE": 4}
    endpoints.sort(key=lambda e: (e["service"], e["path"], method_rank.get(e["method"], 9)))
    for i, e in enumerate(endpoints):
        e["id"] = f"e{i}"
    return dict(summary=(traced or {}).get("summary") or "", services=list(services.values()), stores=list(stores.values()),
                endpoints=endpoints, skipped=(traced or {}).get("skipped") or "")


def _kind_of(step_kind: str) -> str:
    return "cache" if step_kind.startswith("cache") else "db" if step_kind.startswith("db") else "external" if step_kind == "external" else "queue" if step_kind == "queue" else "memory"


def _store_for(step_kind: str, stack: dict) -> str | None:
    if step_kind.startswith("cache"):
        return "redis" if "redis" in stack else "memcached" if "memcached" in stack else "memory-cache"
    if step_kind.startswith("db"):
        for sid in ("postgres", "mysql", "mongo", "supabase", "sqlite", "dynamodb", "firebase"):
            if sid in stack:
                return sid
        return "database"
    if step_kind == "external":
        return "external"
    if step_kind == "queue":
        return next((sid for sid in ("bull", "celery", "sqs", "kafka", "rabbit") if sid in stack), "queue")
    return None
