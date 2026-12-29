const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

process.env.AUTH_TOKEN_SECRET = "test-only-secret-with-enough-length";
process.env.AUTH_TOKEN_TTL_MS = "60000";

const router = require("../routes/api");
const { issueAuthToken } = require("../scripts/security");

const SECURITY_ROUTES = [
  ["get", "/api/hospedes"],
  ["get", "/api/carro"],
  ["post", "/api/cadastro"],
  ["post", "/api/statusservico"],
  ["post", "/api/carro"],
  ["post", "/api/servico"],
  ["post", "/api/reserva"],
  ["post", "/api/updatereserva"],
  ["post", "/api/reservacheck"],
  ["post", "/api/hospedecheck"],
  ["post", "/api/garagem"],
];

// Runs only the route's auth middleware, so no database is needed.
const authorize = (method, routePath, roleName) => {
  const layer = router.stack.find(
    ({ route }) => route?.path === routePath && route.methods[method]
  );
  const token = issueAuthToken({ userId: "1", userType: "funcionario", roleName });
  let status = null;
  const res = {
    status(code) {
      status = code;
      return this;
    },
    json() {
      return this;
    },
  };

  layer.route.stack[0].handle(
    { headers: { authorization: `Bearer ${token}` } },
    res,
    () => {
      status = "allowed";
    }
  );
  return status;
};

for (const [method, routePath] of SECURITY_ROUTES) {
  test(`security staff can use ${method.toUpperCase()} ${routePath}`, () => {
    assert.equal(authorize(method, routePath, "segurança"), "allowed");
  });
}

test("other staff are still rejected from security routes", () => {
  assert.equal(authorize("post", "/api/cadastro", "limpeza"), 403);
});

test("source files contain no double-encoded UTF-8 text", () => {
  const root = path.join(__dirname, "..");
  const garbled = /[\u00c2-\u00f4][\u0080-\u00bf]/;

  for (const folder of ["controllers", "models", "routes", "scripts"]) {
    for (const file of fs.readdirSync(path.join(root, folder))) {
      const source = fs.readFileSync(path.join(root, folder, file), "utf8");
      assert.doesNotMatch(source, garbled, `${folder}/${file}`);
    }
  }
});
