Fix exactly these SonarQube findings, keep the change small, run the tests, do not commit or push.

- javascript:S8786 (MAJOR) asd.js:8 — Simplify this regular expression to reduce its runtime, as it has super-linear performance due to backtracking.
- javascript:S7773 (MINOR) asd.js:51 — Prefer `Number.parseInt` over `parseInt`.
- Web:InputWithoutLabelCheck (MAJOR) eaterylogin.html:39 — Add an "id" attribute to this input field and associate it with a label.
- Web:InputWithoutLabelCheck (MAJOR) eaterylogin.html:48 — Add an "id" attribute to this input field and associate it with a label.
- Web:InputWithoutLabelCheck (MAJOR) eaterylogin.html:50 — Add an "id" attribute to this input field and associate it with a label.
- Web:InputWithoutLabelCheck (MAJOR) eaterysignup.html:38 — Add an "id" attribute to this input field and associate it with a label.
- Web:InputWithoutLabelCheck (MAJOR) eaterysignup.html:42 — Add an "id" attribute to this input field and associate it with a label.
- Web:InputWithoutLabelCheck (MAJOR) eaterysignup.html:52 — Add an "id" attribute to this input field and associate it with a label.