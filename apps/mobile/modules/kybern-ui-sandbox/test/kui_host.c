// A stdio host for the realm core, so the shared session can drive the exact C code the app ships on a desktop
// (`test/sandbox.test.mjs`). Frames on stdin: one header line, then a body of the given byte length.
//   create <id> <memory> <stack> <budget_ms> <len>\n<setup>
//   run <id> <budget_ms> <len>\n<code>
//   memory <id> 0\n           (answers with "<used> <peak>")
//   dispose <id> 0\n
// Each request is answered on stdout with "<status> <len>\n<text>".
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "../cpp/kui_sandbox.h"

#define MAX_REALMS 256
static kui_realm *realms[MAX_REALMS];

static void reply(int status, const char *text, size_t len) {
  printf("%d %zu\n", status, len);
  fwrite(text, 1, len, stdout);
  fflush(stdout);
}

static char *read_body(size_t len) {
  char *body = malloc(len + 1);
  if (!body) exit(2);
  if (len && fread(body, 1, len, stdin) != len) exit(0);
  body[len] = 0;
  return body;
}

int main(void) {
  char op[16];
  while (scanf("%15s", op) == 1) {
    int id = 0;
    if (scanf("%d", &id) != 1 || id < 0 || id >= MAX_REALMS) return 2;
    if (!strcmp(op, "create")) {
      size_t memory, stack, len;
      double budget;
      if (scanf("%zu %zu %lf %zu", &memory, &stack, &budget, &len) != 4) return 2;
      getchar();
      char *setup = read_body(len);
      kui_realm_free(realms[id]);
      realms[id] = kui_realm_new(memory, stack);
      if (!realms[id]) {
        reply(4, "no realm", 8);
      } else {
        char *out;
        size_t out_len;
        int status = kui_realm_eval(realms[id], setup, len, budget, &out, &out_len);
        if (status != 0) {
          kui_realm_free(realms[id]);
          realms[id] = NULL;
        }
        reply(status, out, out_len);
        kui_string_free(out);
      }
      free(setup);
    } else if (!strcmp(op, "run")) {
      double budget;
      size_t len;
      if (scanf("%lf %zu", &budget, &len) != 2) return 2;
      getchar();
      char *code = read_body(len);
      if (!realms[id]) {
        reply(4, "The realm is gone.", 18);
      } else {
        char *out;
        size_t out_len;
        int status = kui_realm_eval(realms[id], code, len, budget, &out, &out_len);
        reply(status, out, out_len);
        kui_string_free(out);
      }
      free(code);
    } else if (!strcmp(op, "memory")) {
      size_t ignored;
      if (scanf("%zu", &ignored) != 1) return 2;
      getchar();
      char text[64];
      int n = snprintf(text, sizeof text, "%zu %zu", kui_realm_memory(realms[id]), kui_realm_peak(realms[id]));
      reply(0, text, (size_t)n);
    } else if (!strcmp(op, "dispose")) {
      size_t ignored;
      if (scanf("%zu", &ignored) != 1) return 2;
      getchar();
      kui_realm_free(realms[id]);
      realms[id] = NULL;
      reply(0, "", 0);
    } else {
      return 2;
    }
  }
  return 0;
}
