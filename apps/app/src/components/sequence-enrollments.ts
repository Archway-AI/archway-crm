export const enrollmentStyles = `
.crm-enrollment-steps .crm-sequence-steps :is(th,td) { padding-inline:3px; }
.crm-sequence-steps td:last-child, .crm-sequence-steps label { font-size:13px; }
.crm-sequence-steps td:first-child button { font-size:14px; font-weight:400; }
.crm-sequence-steps td:first-child button[aria-pressed=true] { text-decoration:underline; text-underline-offset:3px; }
.crm-sequences > div:first-child button[aria-pressed=true] { font-weight:500; }
.crm-sequences > div:first-child button > :is(span,small) { font-weight:400; }
form:has(.crm-sequence-steps) .crm-select-prefix { color:var(--ds-dim); }
.crm-sequence-steps label input { color:var(--ds-dim); font-size:13px; }
.crm-enrollment-list .crm-brand-avatar {float:left;margin-right:.4rem;background:color-mix(in srgb,var(--ds-foreground) 9%,transparent);border-radius:50%;display:grid;place-items:center;width:1.8rem;height:1.8rem}
.crm-sequence-summary .crm-seq-step-btn > .crm-num {border:1px solid color-mix(in srgb,var(--ds-foreground) 42%, transparent);border-radius:50%;width:1.4rem;height:1.4rem;display:grid;place-items:center;text-align:center}
.crm-inbox .crm-sequence-summary .crm-seq-step-btn[data-active=true] {border-bottom-color:var(--ds-line)}
.crm-sequences > div .crm-card {display:grid;padding:0;gap:0}
.crm-sequence-summary .crm-role-name {text-align:left}
.crm-enrollment-list { container-type:inline-size; }
.crm-enrollment-list .crm-enrollment, .crm-enrollment-head {
  display:grid; grid-template-columns: 1fr 1.2fr 1fr 5rem; gap:.7rem;
  align-items:center; padding:.7rem 0; border-bottom:1px solid var(--ds-line);
}
.crm-enrollment { overflow-wrap:anywhere; }
.crm-enrollment small { display:block; color:var(--ds-dim); font-size:.75rem; }
.crm-enrollment-head { font-size:.75rem; color:var(--ds-dim); }
.crm-enrollment-cards {
  display:grid; grid-template-columns:repeat(auto-fit,minmax(min(100%,13rem),1fr)); gap:.75rem; align-items:start;
}
.crm-enrollment-cards .crm-enrollment {
  display:grid; gap:.75rem; padding:1rem; border:1px solid var(--ds-line); border-radius:.5rem;
}
.crm-enrollment-cards .crm-enrollment > div:nth-child(n+2):nth-child(-n+4) {
  display:flex; justify-content:space-between; gap:.5rem; font-size:.8125rem;
}
.crm-enrollment-cards .crm-enrollment > div > small:first-child { margin-right:auto; font-size:13px; }
.crm-enrollment-cards .crm-enrollment > div > span {text-align:right}
.crm-enrollment .crm-role-name {white-space:normal;cursor:pointer;text-align:left;list-style:none}
.crm-enrollment-list {border:1px solid var(--ds-line);border-radius:.75rem;padding:0 .875rem}
.crm-enrollment-list .crm-enrollment-wrap:last-child .crm-enrollment {border:0}
.crm-enrollment-wrap h4 { margin:0 0 .75rem; }
.crm-enrollment-actions { display:grid; gap:.375rem; flex:1; }
.crm-enrollment-actions :is(button,summary) {font-size:13px; font-weight:500; width:100%; border:1px solid var(--ds-line); border-radius:.375rem; padding:.375rem; }
@container(max-width: 36rem) {
  .crm-enrollment-list .crm-enrollment { grid-template-columns:1fr 1fr; }
  .crm-enrollment-head { display:none; }
}

.crm-sequence-summary { gap:.375rem; }
.crm-sequence-summary .crm-seq-wait { display:none; }
.crm-sequence-summary .crm-seq-step-btn > span:last-child { display:flex!important; justify-content:space-between; gap:.75rem!important; }
.crm-sequence-summary .crm-seq-step-btn .crm-dim { flex-shrink:0; }
@media(max-width:700px) {
  .crm-sequence-summary .crm-seq-step-btn > span:last-child { display:grid!important; }
}
`;
