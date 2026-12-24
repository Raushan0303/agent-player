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
SIGNALS = [  # order matters only for display; each function contributes at most one step per kind
    ("cache-read", re.compile(r"\b(redis|cache|rdb|kv|valkey|upstash)\w*\.(get|hget|hgetall|mget|exists|smembers|zrange\w*|getex|json\.get)\(|getOrSet|unstable_cache|@cache\b|@cached\b|lru_cache|\bcached\(|\bremember\(|max-age=\d|s-maxage|\brevalidate\s*[:=]\s*\d", re.I)),
    ("cache-write", re.compile(r"\b(redis|cache|rdb|kv|valkey|upstash)\w*\.(set|setex|hset|incr\w*|expire|del|delete|lpush|rpush|zadd|sadd|json\.set)\(|revalidate(Tag|Path)\(", re.I)),
    ("db-write", re.compile(r"prisma\.\w+\.(create\w*|update\w*|upsert|delete\w*)\(|\b[A-Z]\w*\.(create|insertMany|updateOne|updateMany|findByIdAndUpdate|findOneAndUpdate|findByIdAndDelete|findOneAndDelete|deleteOne|deleteMany|bulkCreate|bulkWrite|destroy|upsert|bulk_create|replaceOne)\(|\b(session|db|database|repo\w*|repository|conn|cursor|tx|trx)\w*\.(add|add_all|commit|merge|delete|insert\w*|update\w*|save|upsert)\(|\.save\(\s*\)|\bINSERT\s+INTO\b|\bUPDATE\s+\w+\s+SET\b|\bDELETE\s+FROM\b|\.from\([^)]*\)\s*\.(insert|update|upsert|delete)\(|\binsert\(\s*[A-Z]\w*\)|\bupdate\(\s*[A-Z]\w*\)")),
    ("db-read", re.compile(r"prisma\.\w+\.(find\w*|count|aggregate|groupBy)\(|\b[A-Z]\w*\.(find|findOne|findById|findAll|findMany|findFirst|findUnique|findAndCountAll|countDocuments|aggregate|count|get_or_none|objects)\b|\b(session|db|database|conn|cursor|pool|knex|sql|repo\w*|repository|supabase|client\.db)\w*\.(query|execute|get|scalar\w*|select|from|fetch\w*|find\w*|one|many|any)\(|\bselect\(\s*[A-Z]|\bSELECT\b.{0,80}\bFROM\b|\.populate\(|\.lean\(\)|\.objects\.")),
    ("external", re.compile(r"\bfetch\(\s*[`'\"h\w]|axios(\.\w+)?\(|\brequests\.(get|post|put|delete|request)\(|httpx\.|aiohttp\.|\.messages\.create\(|chat\.completions|\bopenai\.|\banthropic\.|\bstripe\.|razorpay\.|twilio\.|\bs3\.|boto3\.client|sendMail\(|send_mail\(|\.send_email\(|\bgot\(")),
    ("file-write", re.compile(r"\.write_(text|bytes)\(|open\([^)]*['\"][wa]b?['\"]|json\.dump\(|shutil\.(copy|move)|fs\.(writeFile|appendFile|promises\.writeFile)|\.to_csv\(|os\.replace\(|\.unlink\(")),
    ("file-read", re.compile(r"\.read_(text|bytes)\(|\bopen\(|json\.load\(|\.glob\(|\.iterdir\(|os\.listdir|os\.scandir|fs\.(readFile|readdir|existsSync|promises\.readFile)|FileResponse\(|send_file\(|\.exists\(\)")),
    ("queue", re.compile(r"\.delay\(|\.apply_async\(|\benqueue\w*\(|\b\w*[qQ]ueue\w*\.add\(|\.send_task\(|producer\.send|\bsqs\.|\.add_task\(|\.add_job\(")),
]
AUTH = re.compile(r"Depends\(\s*(get_current_\w*|auth\w*|require_\w*|verify\w*)|@login_required|@UseGuards|@PreAuthorize|\bcurrent_user\b|jwt\.verify|requireAuth|isAuthenticated")
AUTH_NAME = re.compile(r"auth|token|admin|guard|protect|login|jwt|role|permission|verify|session|require", re.I)
NOT_CALLEE = set("""get set post put patch delete head json send status push map filter reduce forEach find includes join split log error warn info debug
then catch finally toString parse stringify keys values entries assign len str int float bool dict list tuple print isinstance range min max append
extend format strip lower upper replace startswith endswith items update pop sort sorted Depends HTTPException Query Path Body File Form Header next res
req require Error Promise resolve reject setTimeout Number String Boolean Date Math Array Object JSON console parseInt parseFloat router app use route
async await return if for while switch catch function const let var new typeof super this self cls getattr setattr hasattr enumerate zip open any all
sum abs round isArray from of slice splice concat indexOf trim toLowerCase toUpperCase match test exec now Response JSONResponse jsonify redirect
render abort make_response NextResponse Request URL URLSearchParams Headers Map Set Symbol BigInt Buffer describe it expect fail success ok
model_dump dict json_response to_dict as_dict model_validate validate getattr""".split())
GENERIC = {"get", "list", "update", "delete", "find", "create", "save", "add", "remove", "all", "one", "first", "filter", "count", "exists", "set"}
DATA_OBJ = re.compile(r"repo|service|crud|store|dao|model|manager|client|db|cache|redis|svc|api|gateway|provider|adapter|[A-Z]", 0)
DEF_PY = re.compile(r"^\s*(?:async\s+)?def\s+(\w+)\s*\(", re.M)
DEF_JS = re.compile(r"(?:^|\n)\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*(\w+)\s*\(|(?:^|\n)\s*(?:export\s+)?(?:const|let|var)\s+(\w+)\s*(?::[^=\n]+)?=\s*(?:async\s+)?(?:function\b|\([^)]*\)\s*(?::[^=\n]+)?=>|\w+\s*=>)|(?:^|\n)[ \t]+(?:public\s+|private\s+|protected\s+|static\s+|async\s+|override\s+)*(\w+)\s*\([^)\n]*\)\s*(?::\s*[^{\n]+)?\{")
DEF_GO = re.compile(r"^func\s+(?:\([^)]*\)\s*)?(\w+)\s*\(", re.M)
JS_KEYWORDS = {"if", "for", "while", "switch", "catch", "return", "function", "constructor", "else", "do", "try", "with"}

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
                st = os.stat(os.path.join(self.cwd, f))
            except OSError:
                continue
            size = st.st_size
            lines = 0
            if ext in TEXT_EXT and size < 2_000_000:
                try:
                    with open(os.path.join(self.cwd, f), "rb") as fh:
                        lines = fh.read().count(b"\n")
                except OSError:
                    pass
            rows.append([f, lines, size, int(st.st_mtime * 1000)])  # path, lines, bytes, last changed (ms)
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
        local = {}
        for m in PY_ROUTER.finditer(text):
            call = text[m.start(2): m.start(2) + 400].split("\n)", 1)[0]
            pm = PY_PREFIX.search(call)
            local[m.group(1)] = pm.group(1) if pm else ""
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

    # -- function index (name → definitions) for following calls
    def defs(self) -> dict[str, list[tuple[str, int]]]:
        if hasattr(self, "_defs"):
            return self._defs
        idx: dict[str, list[tuple[str, int]]] = {}
        for f in self.files:
            ext = os.path.splitext(f)[1].lower()
            if ext not in SRC_EXT or re.search(r"(^|/)(tests?|__tests__)/|\.(test|spec)\.\w+$", f):
                continue
            text = self.src(f)
            if not text:
                continue
            rx = DEF_PY if ext == ".py" else DEF_GO if ext == ".go" else DEF_JS
            for m in rx.finditer(text):
                name = next((g for g in m.groups() if g), None)
                if not name or name in JS_KEYWORDS or (name in NOT_CALLEE and name not in GENERIC):
                    continue
                pos = m.start() + (1 if text[m.start()] == "\n" else 0)
                idx.setdefault(name, []).append((f, text.count("\n", 0, pos) + 1))
        self._defs = idx
        return idx

    def fn_body(self, f: str, line: int) -> list[str]:
        """Lines of the function starting at `line` (1-based): indentation for Python, braces elsewhere."""
        lines = self.src(f).splitlines()
        i = line - 1
        if i >= len(lines):
            return []
        if f.endswith(".py"):
            while i < len(lines) and lines[i].lstrip().startswith("@"):
                i += 1  # decorators → the def
            if i < len(lines) and not re.match(r"\s*(async\s+)?def ", lines[i]):
                for k in range(i, min(len(lines), i + 12)):
                    if re.match(r"\s*(async\s+)?def ", lines[k]):
                        i = k
                        break
            if i >= len(lines):
                return []
            ind = len(lines[i]) - len(lines[i].lstrip())
            out = [lines[i]]
            for l in lines[i + 1 : i + 200]:
                if l.strip() and len(l) - len(l.lstrip()) <= ind and not l.lstrip().startswith((")", "]", "}")):
                    break
                out.append(l)
            return out
        depth, seen, out = 0, False, []
        for l in lines[i : i + 220]:
            out.append(l)
            code = re.sub(r"(['\"`])(?:\\.|(?!\1).)*\1", "", l)
            depth += code.count("{") - code.count("}")
            seen = seen or "{" in code
            if seen and depth <= 0:
                break
            if not seen and len(out) >= 4:
                break
        return out

    def _resolve_callee(self, name: str, obj: str | None, near: str) -> tuple[str, int] | None:
        cands = self.defs().get(name)
        if not cands:
            return None
        if len(cands) == 1:
            return cands[0]
        low = (obj or "").lower()
        role = next((r for r in ("controller", "service", "repository", "repo", "handler", "model", "client") if low.endswith(r)), "")
        key = re.sub(r"(controller|service|repository|repo|router|handler|model|client)$", "", low).rstrip("s_")
        same_dir = os.path.dirname(near)
        return max(cands, key=lambda c: (bool(key and key in c[0].lower()) * 3) + (bool(role and role[:4] in os.path.basename(c[0]).lower()) * 2)
                   + (os.path.dirname(c[0]) == same_dir) * 1 - c[0].count("/") * 0.01)

    def _callees(self, lines: list[str], skip: str | None) -> list[tuple[str, str | None]]:
        out, seen = [], set()
        for l in lines:
            if l.lstrip().startswith(("#", "//", "*", "import ", "from ")):
                continue
            for m in re.finditer(r"(?:\b(\w+)(?:\([^()]*\))?\s*\.\s*)?\b(\w+)\s*\(", l):
                obj, name = m.group(1), m.group(2)
                if obj and name in GENERIC and DATA_OBJ.search(obj) and name not in seen:
                    seen.add(name)
                    out.append((name, obj))
                    continue
                if name in NOT_CALLEE or name in JS_KEYWORDS or name == skip or name in seen or name[0].isupper() and not obj:
                    continue
                seen.add(name)
                out.append((name, obj))
        return out

    # -- one endpoint + a static read of its handler path (handler → callees, 2 levels)
    def _ep(self, method: str, path: str, f: str, text: str, pos: int, fw: str) -> dict:
        line = text.count("\n", 0, pos) + 1
        route_line = text.splitlines()[line - 1] if line - 1 < len(text.splitlines()) else ""
        body = self.fn_body(f, line)
        name = None
        for l in body[:8]:
            nm = re.search(r"(?:async\s+)?(?:def|function)\s+(\w+)|(?:const|let)\s+(\w+)\s*=|(?:public|private)?\s*(?:async\s+)?(\w+)\s*\([^)]*\)\s*(?::[^{]+)?\{", l)
            if nm and not route_line.strip().startswith(("router.", "app.")):
                name = next(g for g in nm.groups() if g)
                break
        auth = any(AUTH.search(l) for l in body)
        # route args: router.get('/x', authenticateToken, requireAdmin, getUsers)
        handler_ref = None
        am = re.search(r"\(\s*[`\"'][^`\"']*[`\"']\s*,(.*)", route_line)
        if am:
            idents = re.findall(r"(?:^|,)\s*([\w.]+)\s*(?=,|\)|$)", am.group(1))
            if idents:
                *mw, last = idents
                handler_ref = last.split(".")
                name = name or handler_ref[-1]
                auth = auth or any(AUTH_NAME.search(x) for x in mw)
        flow: list[dict] = []
        seen_fn = {(f, line)}
        frontier = [(f, line, body, None)]
        if handler_ref:
            hit = self._resolve_callee(handler_ref[-1], handler_ref[0] if len(handler_ref) > 1 else None, f)
            if hit and hit not in seen_fn:
                seen_fn.add(hit)
                frontier.append((hit[0], hit[1], self.fn_body(*hit), handler_ref[-1]))
        for depth in range(3):
            nxt = []
            for ff, ll, lines, via in frontier:
                got = set()
                for k, l in enumerate(lines):
                    for kind, rx in SIGNALS:
                        if kind not in got and rx.search(l):
                            got.add(kind)
                            flow.append(dict(kind=kind, what=l.strip()[:120], where=f"{ff}:{ll + k}", via=via, depth=depth))
                if depth < 2:
                    for cname, obj in self._callees(lines[1:] if lines is body and not handler_ref else lines, skip=via)[:10]:
                        hit = self._resolve_callee(cname, obj, ff)
                        if hit and hit not in seen_fn:
                            seen_fn.add(hit)
                            nxt.append((hit[0], hit[1], self.fn_body(*hit), cname))
            frontier = nxt[:14]
            if not frontier:
                break
        order = {"cache-read": 0, "db-read": 1, "external": 2, "db-write": 3, "cache-write": 4, "queue": 5}
        flow.sort(key=lambda s: (order.get(s["kind"], 9), s["depth"]))
        dedup, kinds = [], set()
        for s_ in flow:
            if s_["kind"] in kinds:
                continue
            kinds.add(s_["kind"])
            dedup.append(s_)
        return dict(method=method, path=path, file=f, line=line, handler=name, framework=fw, auth=auth,
                    flow=dedup, strategy=strategy_of(dedup), source="static")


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
    if "file-write" in kinds:
        return "disk-write"
    if "file-read" in kinds:
        return "disk-every-time"
    return "compute"


DB_IMPORT = {
    "mongo": re.compile(r"mongoose|from ['\"]mongodb['\"]|pymongo|motor\.|MongoClient|beanie"),
    "postgres": re.compile(r"sqlalchemy|sqlmodel|asyncpg|psycopg|from ['\"]pg['\"]|require\(['\"]pg['\"]\)|@prisma/client|drizzle-orm/(pg|node-postgres|postgres)|typeorm|sequelize|knex|pgx|lib/pq"),
    "mysql": re.compile(r"mysql2?|pymysql|aiomysql"),
    "sqlite": re.compile(r"sqlite3|better-sqlite3|aiosqlite"),
    "supabase": re.compile(r"@supabase/supabase-js|from supabase|createClient\(.*supabase", re.I),
    "dynamodb": re.compile(r"client-dynamodb|DynamoDB|pynamodb"),
    "firebase": re.compile(r"firebase-admin|firestore"),
}


def db_rank(s: "Scanner") -> tuple[list[str], dict[str, str]]:
    """Databases ordered by how many source files import them, and file → db for files that import exactly one."""
    count: dict[str, int] = {}
    per_file: dict[str, str] = {}
    for f in s.files:
        if os.path.splitext(f)[1].lower() not in SRC_EXT:
            continue
        text = s.src(f)[:6000]
        hits = [k for k, rx in DB_IMPORT.items() if rx.search(text)]
        for k in hits:
            count[k] = count.get(k, 0) + 1
        if len(hits) == 1:
            per_file[f] = hits[0]
    return sorted(count, key=lambda k: -count[k]), per_file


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
    rank, per_file = db_rank(s)
    for e in eps:
        for st in e["flow"]:
            if st["kind"].startswith("db"):
                st["db"] = per_file.get(st["where"].rpartition(":")[0])
    fileset = s.fileset
    for e in eps:
        e["service"] = _service_of(fileset, e["file"])
    for sid in rank:  # a DB the code imports is real even if no manifest named it
        meta = next((x for x in STACK if x[0] == sid), None)
        if meta and not any(x["id"] == sid for x in stack):
            stack.append(dict(id=sid, kind=meta[1], label=meta[2], evidence="imported in source"))
    return dict(cwd=cwd, name=os.path.basename(cwd.rstrip("/")), tree=tree, langs=langs, lines=total, stack=stack, dbRank=rank,
                endpoints=eps, scannedIn=round(time.time() - t0, 2), **git_info(cwd))


def files_only(cwd: str) -> dict:
    """The folder alone, for the Files view: paths, sizes and languages, without the code scan."""
    tree, langs, total = Scanner(cwd).tree()
    return dict(cwd=cwd, name=os.path.basename(cwd.rstrip("/")), tree=tree, langs=langs, lines=total, **git_info(cwd))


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
        flow = [dict(kind=s["kind"], store=s.get("db") or _store_for(s["kind"], stack, sc.get("dbRank")), what=s["what"], where=s["where"], when="always", ok=True) for s in e["flow"]]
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
    return "file" if step_kind.startswith("file") else "cache" if step_kind.startswith("cache") else "db" if step_kind.startswith("db") else "external" if step_kind == "external" else "queue" if step_kind == "queue" else "memory"


def _store_for(step_kind: str, stack: dict, rank: list | None = None) -> str | None:
    if step_kind.startswith("cache"):
        return "redis" if "redis" in stack else "memcached" if "memcached" in stack else "memory-cache"
    if step_kind.startswith("db"):
        if rank:
            return rank[0]
        for sid in ("postgres", "mysql", "mongo", "supabase", "sqlite", "dynamodb", "firebase"):
            if sid in stack:
                return sid
        return "database"
    if step_kind == "external":
        return "external"
    if step_kind.startswith("file"):
        return "disk"
    if step_kind == "queue":
        return next((sid for sid in ("bull", "celery", "sqs", "kafka", "rabbit") if sid in stack), "queue")
    return None


# ---------------------------------------------------------------- trace manager
class RepoMaps:
    """Static scans (cached briefly) + Claude traces (persisted per repo)."""

    SCAN_TTL = 20.0

    def __init__(self, runner, broker, data: Path):
        self.runner, self.broker = runner, broker
        self.dir = data / "repomaps"
        self.scans: dict[str, tuple[float, dict]] = {}
        self.trees: dict[str, tuple[float, dict]] = {}
        self.runs: dict[str, object] = {}

    def _file(self, cwd: str) -> Path:
        import hashlib
        return self.dir / (hashlib.sha1(cwd.encode()).hexdigest()[:16] + ".json")

    def load(self, cwd: str) -> dict | None:
        try:
            return json.loads(self._file(cwd).read_text())
        except (OSError, ValueError):
            return None

    def _save(self, cwd: str, rec: dict) -> None:
        self.dir.mkdir(parents=True, exist_ok=True)
        tmp = self._file(cwd).with_suffix(".tmp")
        tmp.write_text(json.dumps(rec))
        tmp.replace(self._file(cwd))

    def files(self, cwd: str, fresh: bool = False) -> dict:
        """The Files view's read: the full scan when one is fresh, else the folder alone (kept 20 s)."""
        hit = self.scans.get(cwd)
        if hit and not fresh and time.time() - hit[0] < self.SCAN_TTL:
            return hit[1]
        hit = self.trees.get(cwd)
        if hit and not fresh and time.time() - hit[0] < self.SCAN_TTL:
            return hit[1]
        sc = files_only(cwd)
        self.trees[cwd] = (time.time(), sc)
        return sc

    def scan(self, cwd: str, fresh: bool = False) -> dict:
        hit = self.scans.get(cwd)
        if hit and not fresh and time.time() - hit[0] < self.SCAN_TTL:
            return hit[1]
        sc = scan(cwd)
        self.scans[cwd] = (time.time(), sc)
        return sc

    @staticmethod
    def meta(rec: dict | None) -> dict | None:
        if not rec:
            return None
        return {k: rec.get(k) for k in ("status", "startedAt", "endedAt", "head", "cost", "sessionId", "runId", "error")}

    def view(self, cwd: str, fresh: bool = False) -> dict:
        sc = self.scan(cwd, fresh)
        rec = self.load(cwd)
        if rec and rec.get("status") == "tracing" and cwd not in self.runs:
            rec.update(status="failed", error="Interrupted (Agent Player restarted)")
        traced = rec.get("map") if rec else None
        changed = changed_since(cwd, rec.get("head")) if rec and rec.get("head") and traced else []
        m = merge(sc, traced)
        ch = set(changed)
        for e in m["endpoints"]:
            files = {(e.get("handler") or "").rpartition(":")[0]} | {(s.get("where") or "").rpartition(":")[0] for s in e["flow"]}
            e["changed"] = bool(ch & files)
        out = {k: v for k, v in sc.items() if k != "endpoints"}
        out.update(map=m, trace=self.meta(rec), changed=changed[:200])
        return out

    async def start(self, cwd: str) -> dict:
        import asyncio
        if cwd in self.runs:
            raise RuntimeError("a trace is already running for this repo")
        sc = await asyncio.to_thread(self.scan, cwd, True)
        rec = self.load(cwd) or {}
        rec.update(cwd=cwd, status="tracing", startedAt=time.time() * 1000, endedAt=None, error=None, head=sc.get("head"))
        self._save(cwd, rec)
        self.runs[cwd] = True
        self._publish(cwd, rec)
        asyncio.create_task(self._trace(cwd, sc, rec))
        return self.meta(rec)

    async def _trace(self, cwd: str, sc: dict, rec: dict) -> None:
        from .missions import _extract_json
        try:
            run = await self.runner.start(cwd=cwd, prompt=trace_prompt(sc), mode="discuss", resume=None, fork=False, playbook=None,
                                          tag=dict(repomap=cwd, role="trace"))
            self.runs[cwd] = run
            rec.update(runId=run.id)
            self._save(cwd, rec)
            self._publish(cwd, rec)
            await run.done.wait()
            rec.update(cost=run.cost or 0, sessionId=run.session_id)
            got = _extract_json(run.result_text)
            if got and isinstance(got.get("endpoints"), list):
                rec.update(map=got, status="done")
            else:
                rec.update(status="failed", error="Stopped" if run.status == "stopped" else "The trace did not return a usable map" + (f": {run.result_text[:200]}" if run.result_text else ""))
        except Exception as e:  # surface, never crash the server
            rec.update(status="failed", error=str(e))
        rec["endedAt"] = time.time() * 1000
        self.runs.pop(cwd, None)
        self._save(cwd, rec)
        self._publish(cwd, rec)

    async def stop(self, cwd: str) -> bool:
        run = self.runs.get(cwd)
        if run is None or run is True:
            return False
        return await self.runner.stop(run.id)

    def _publish(self, cwd: str, rec: dict) -> None:
        self.broker.publish(dict(type="repomap", cwd=cwd, trace=self.meta(rec)))
