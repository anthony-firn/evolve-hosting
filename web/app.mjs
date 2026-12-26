import { verifyBrowser, boundedText } from '../src/browser.mjs';
import { LIMITS, expired, requireExpiry, requireThat } from '../src/protocol.mjs';
import { algorandUsdc, donationPlan, prepareDonation, fetchDonationReceipt } from '../src/support.mjs';
const $ = (id) => document.getElementById(id);
const el = (tag, text, className) => { const node = document.createElement(tag); if (text !== undefined) node.textContent = text; if (className) node.className = className; return node; };
const bytes = (n) => n < 1000 ? `${n} B` : `${(n / 1000).toFixed(1)} KB`;
const commandsFor = (trusted) => (trusted ? '' : '# publisher.pub.pem must come from the publisher or another source you trust, not from a mirror.\n') + `node bin/evolve-hosting.mjs verify --bundle release.evolve.json --key publisher.pub.pem
node bin/evolve-hosting.mjs activate --bundle release.evolve.json --key publisher.pub.pem --store .state/mirror
node bin/evolve-hosting.mjs serve --key publisher.pub.pem --store .state/mirror`;
$('commands').textContent = commandsFor(false);
// recent: the last release whose signature verified, shown or refused, which the Forget control checks again.
let active = null, candidate = null, recent = null, verifyVersion = 0, planVersion = 0, used = new Set();
const notice = (message, state = false) => { $('notice').textContent = message; $('notice').classList.toggle('error', state === true); $('notice').classList.toggle('pending', state === 'pending'); };
const message = (error) => error?.code ? error.message : 'Could not complete this operation. Check the input or connection and try again.';
// A key fetched from the same mirror as the bundle proves only consistency. Support turns on once the key comes from elsewhere.
const confirmed = (release) => release?.source === 'pasted' || release?.source === 'fingerprint';
// An expired release may be an old copy that a mirror kept serving, with old recipients, so support stays off. A v1 release
// never expires, so on a first visit an old copy looks current: support stays on for it, under a warning, unless the panel
// is deployed with the require-expiry policy, which refuses v1 releases altogether. The published example is v1.
const supportable = (release) => confirmed(release) && !expired(release.manifest);
// Set by whoever deploys this panel: <meta name="evolve-hosting-require-expiry" content="true"> refuses releases with no
// expiry date (schema v1), which never stop verifying, and expired ones.
const expiryRequired = document.querySelector('meta[name="evolve-hosting-require-expiry"]')?.content === 'true';
// The highest sequence verified in this browser for each publisher key and project, so an older copy is not shown as current.
// localStorage belongs to the whole origin: every page and script it serves (the mirrored app and, on a shared host, other
// projects) can read, change or delete these values. A changed value can only make the panel refuse a release, so the
// refusal says the value may be wrong and the Forget control clears it. This catches a stale copy, not a mirror that
// changes this page.
const seenPrefix = (fingerprint) => `evolve-hosting.highest.${fingerprint}.`;
const seenKey = (release) => seenPrefix(release.fingerprint) + release.manifest.project.id;
// Only a positive safe integer written in plain decimal digits counts; any other stored value is ignored.
const highestSeen = (release) => { try { const raw = localStorage.getItem(seenKey(release)); return /^[1-9][0-9]{0,15}$/.test(raw) && Number.isSafeInteger(Number(raw)) ? Number(raw) : 0; } catch { return 0; } };
const remember = (release) => { try { if (release.manifest.sequence > highestSeen(release)) localStorage.setItem(seenKey(release), String(release.manifest.sequence)); } catch {} };
// Narrow guard: text copied from this page (which the mirror controls) and entered before the window lost focus
// cannot have come from an outside source. A fingerprint typed by hand, dragged, or copied after switching away is not detected.
let copiedHere = '';
document.addEventListener('copy', () => { copiedHere = String(getSelection()).replace(/[\s:]/g, '').toLowerCase(); });
addEventListener('blur', () => { copiedHere = ''; });
function download(text, name, type) {
  const url = URL.createObjectURL(new Blob([text], { type })), link = el('a'); link.href = url; link.download = name; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
}
async function verify(text, pem, source) {
  const version = ++verifyVersion; $('verify').disabled = true;
  try {
    const release = await verifyBrowser(text, pem);
    if (version !== verifyVersion) return;
    recent = { fingerprint: release.fingerprint, text, pem, source }; $('forget').disabled = false;
    if (expiryRequired) requireExpiry(release.manifest);
    const seen = highestSeen(release);
    requireThat(release.manifest.sequence >= seen, 'E_DOWNGRADE', `This copy has sequence ${release.manifest.sequence}, but this browser remembers sequence ${seen} for the same publisher key and project. Either a newer release was verified in this browser before and a mirror is serving an out-of-date copy, or the remembered value is wrong: any page or script on this site can change it. Get the current release from the publisher. If you trust this copy, choose "Forget what this browser remembers about this publisher" to clear the value and check this copy again.`);
    remember(release); release.source = source; active = release; used = new Set(); planVersion++;
    render(release);
  } catch (error) { if (version === verifyVersion) notice(message(error) + (active ? ' The previous verified release remains displayed.' : ''), true); }
  finally { if (version === verifyVersion) $('verify').disabled = false; }
}
function render(release) {
  const m = release.manifest, trusted = confirmed(release), stale = expired(m), support = trusted && !stale;
  const expiry = m.expiresAt ? ` It expires at ${m.expiresAt}.` : ' This release has no expiry date (schema v1), so an old copy looks the same as the current one. Use Check mirrors to look for a newer release.';
  $('version').textContent = m.version; $('file-count').textContent = m.files.length;
  $('size').textContent = bytes(m.files.reduce((n, f) => n + f.size, 0)); $('backend-count').textContent = m.backends.length;
  $('project').textContent = m.project.name; $('description').textContent = m.project.description;
  $('release-hash').textContent = release.id; $('fingerprint').textContent = release.fingerprint;
  $('fingerprint-label').textContent = trusted ? 'Publisher key fingerprint' : 'Fingerprint of the key this mirror serves (not confirmed)';
  $('download-key').textContent = trusted ? 'Download public key' : "Download this mirror's key (not confirmed)"; $('commands').textContent = commandsFor(trusted);
  $('verified').textContent = stale ? 'Release expired' : !trusted ? 'Key not confirmed' : m.expiresAt ? 'Bundle verified' : 'Verified, no expiry date'; $('verified').classList.toggle('unconfirmed', !support); $('confirm-key').hidden = trusted;
  if (stale) notice(`This release expired at ${m.expiresAt}. A mirror may be serving an out-of-date copy. Get the current release from the publisher; support stays off for an expired release.`, true);
  else notice(trusted ? (release.source === 'fingerprint' ? 'Fingerprint confirmed. Signature and every public asset verified against this publisher key.' : 'Signature and every public asset verified against the publisher key you supplied.') + expiry
    : "Next step: confirm the publisher. The signature matches the key this mirror serves, which proves nothing about who published it. Enter the publisher fingerprint from the publisher's README or another place you trust, or paste the publisher key. Support links turn on after that.", trusted ? false : 'pending');
  $('download').disabled = false; $('download-key').disabled = false; $('check-mirrors').disabled = false;
  $('assets').replaceChildren(...m.files.map((f) => { const item = el('li'); item.append(el('span', f.path), el('span', bytes(f.size))); item.title = f.sha256; return item; }));
  $('mirror-list').replaceChildren(...m.mirrors.map((mirror) => {
    const row = el('div', undefined, 'mirror'), link = el('a', mirror.name); link.href = mirror.url; link.target = '_blank'; link.rel = 'noopener noreferrer';
    row.append(link, el('small', mirror.url), el('div', 'Not checked', 'status')); return row;
  }));
  if (!m.mirrors.length) $('mirror-list').append(el('p', 'No public mirrors are listed. You can still download and serve this release.'));
  $('backend-description').textContent = m.backends.length ? m.backends.map(b => `${b.name}: ${b.purpose} (${b.url})`).join(' | ') : 'This application has no declared backend. Its public files are sufficient to run it. Browser-local data belongs to each origin.';
  $('fairground').href = m.support.fairgroundURL; $('fairground').hidden = !support; $('support-warning').hidden = !support || !!m.expiresAt;
  $('recipients').replaceChildren(...m.support.recipients.map((r) => {
    const row = el('div', undefined, 'recipient'), label = el('label'), checkbox = el('input'); checkbox.type = 'checkbox'; checkbox.dataset.id = r.id; checkbox.disabled = !support;
    label.append(checkbox, document.createTextNode(r.name));
    const input = el('input'); input.type = 'text'; input.inputMode = 'decimal'; input.value = '5.00'; input.setAttribute('aria-label', `USDC amount for ${r.name}`); input.dataset.amount = r.id; input.disabled = !support;
    row.append(label, el('p', r.address, 'address'), el('small', `${r.role} | ${trusted ? 'Publisher-reviewed' : 'Listed by this release; publisher not confirmed'} | ${new URL(r.origin).hostname}`), input);
    for (const control of [input, checkbox]) control.addEventListener('input', invalidatePayments);
    return row;
  }));
  $('operators').textContent = stale ? 'Support is off because this release has expired. Get the current release from the publisher.' : !trusted ? 'Support turns on after you confirm the publisher above. The key on this page came from the mirror being checked.' : m.support.recipients.some(r => r.role === 'hosting') ? 'Hosting recipients are reviewed by this publisher. There are no traffic-based rewards.' : 'No community hosting recipients are listed yet. You can run a mirror without donating.';
  $('prepare').disabled = !support || !m.support.recipients.length;
  invalidatePayments();
}
function invalidatePayments() { planVersion++; $('payments').replaceChildren(); $('payment-status').textContent = ''; }
$('verify').onclick = async () => {
  if (!candidate) return notice('Choose a release bundle before verifying.', true);
  await verify(candidate, $('key').value, 'pasted');
};
$('confirm-fingerprint').onclick = () => {
  const release = active, typed = $('trusted-fingerprint').value.replace(/[\s:]/g, '').toLowerCase(); if (!release) return;
  if (/^[a-f0-9]{64}$/.test(typed) && copiedHere.includes(typed)) return notice("That fingerprint was copied from this page, and this mirror controls what the page shows. Get it from the publisher's README or another place you trust.", true);
  if (typed !== release.fingerprint) return notice(/^[a-f0-9]{64}$/.test(typed) ? 'That fingerprint does not match the key this mirror serves. Do not send support through this copy.' : 'Paste the 64-character SHA-256 fingerprint.', true);
  release.source = 'fingerprint'; render(release);
};
$('bundle').onchange = async (event) => {
  candidate = null;
  const file = event.target.files[0]; if (!file) return;
  if (file.size > LIMITS.bundle) return notice('The bundle exceeds the 24 MB import limit.', true);
  candidate = await file.text(); notice('File loaded locally. Verify it against your separately trusted public key.');
};
// Clears the remembered sequences for the last publisher key seen, then checks that release again. An older copy from that
// key is caught again only after a newer release is verified in this browser.
$('forget').onclick = async () => {
  const last = recent; if (!last) return;
  try { for (const key of Object.keys(localStorage)) if (key.startsWith(seenPrefix(last.fingerprint))) localStorage.removeItem(key); } catch {}
  await verify(last.text, last.pem, last.source);
};
$('download').onclick = () => active && download(active.text, 'release.evolve.json', 'application/json');
$('download-key').onclick = () => active && download(active.pem, confirmed(active) ? 'publisher.pub.pem' : 'mirror-key-not-confirmed.pub.pem', 'text/plain');
$('copy').onclick = async () => { try { await navigator.clipboard.writeText($('commands').textContent); $('copy').textContent = 'Copied'; } catch { $('copy').textContent = 'Select and copy the commands above'; } };
$('check-mirrors').onclick = async () => {
  const release = active; if (!release) return;
  $('check-mirrors').disabled = true; let newest = null;
  try {
    await Promise.all(release.manifest.mirrors.map(async (mirror, i) => {
      const row = $('mirror-list').children[i], state = row.querySelector('.status');
      state.textContent = 'Checking...';
      try {
        const result = JSON.parse(await boundedText(new URL('.well-known/evolve-hosting.json', mirror.url), 256_000));
        if (result.schema !== 'evolve-hosting.mirror.v1' || result.fingerprint !== release.fingerprint) throw Error();
        if (result.releaseId !== release.id && result.manifest?.sequence > release.manifest.sequence) {
          // Freshness: a claimed newer release counts only if this same key signed it for this project.
          const newer = await verifyBrowser(await boundedText(new URL('__evolve/release.json', mirror.url)), release.pem);
          if (newer.manifest.project.id !== release.manifest.project.id || newer.manifest.sequence <= release.manifest.sequence) throw Error();
          remember(newer); state.textContent = `Serves a newer signed release: ${newer.manifest.version} (sequence ${newer.manifest.sequence})`; state.classList.add('error');
          if (!newest || newer.manifest.sequence > newest.sequence) newest = { sequence: newer.manifest.sequence, name: mirror.name };
          return;
        }
        if (result.releaseId !== release.id) throw Error();
        state.textContent = 'Reports this release'; state.classList.remove('error');
      } catch { state.textContent = 'Unavailable or reports a different release'; state.classList.add('error'); }
    }));
    if (newest && release === active) notice(`This copy is out of date: ${newest.name} serves a newer release signed by the same key (sequence ${newest.sequence}). Use that release and check its recipients before sending support.`, true);
  } finally { $('check-mirrors').disabled = false; }
};
$('prepare').onclick = async () => {
  if (!active || !supportable(active)) return;
  const release = active, current = ++planVersion, amounts = {};
  $('prepare').disabled = true; $('payments').replaceChildren(); $('payment-status').textContent = 'Checking the selected recipients on Algorand mainnet...';
  try {
    for (const check of $('recipients').querySelectorAll('input[type=checkbox]:checked')) {
      const value = [...$('recipients').querySelectorAll('[data-amount]')].find(n => n.dataset.amount === check.dataset.id).value;
      if (!/^\d{1,4}(?:\.\d{1,6})?$/.test(value)) throw Error();
      const [whole, part = ''] = value.split('.'); amounts[check.dataset.id] = String(BigInt(whole) * 1_000_000n + BigInt(part.padEnd(6, '0')));
    }
    const plan = await prepareDonation(donationPlan(release.manifest, amounts));
    if (current !== planVersion || release !== active) return;
    $('payment-status').textContent = `Total: ${(Number(plan.total) / 1_000_000).toFixed(6)} USDC across ${plan.payments.length} explicit payment(s), plus wallet fees. Review each recipient before signing.`;
    for (const payment of plan.payments) {
      const card = el('div', undefined, 'payment'), link = el('a', `Open wallet: ${(Number(payment.amount) / 1_000_000).toFixed(6)} USDC`, 'wallet-link'); link.href = payment.link;
      const input = el('input'); input.type = 'text'; input.maxLength = 52; input.placeholder = 'Confirmed transaction ID'; input.setAttribute('aria-label', `Transaction ID for ${payment.name}`);
      const confirm = el('button', 'Check receipt'), result = el('p');
      confirm.onclick = async () => {
        if (current !== planVersion) return;
        confirm.disabled = true;
        try {
          await fetchDonationReceipt(payment, input.value.trim().toUpperCase(), used);
          if (current !== planVersion) return;
          result.textContent = 'Confirmed: asset, recipient, exact amount, unique note and time match this payment.';
          link.remove(); input.disabled = true;
        } catch (error) { result.textContent = message(error); confirm.disabled = false; }
      };
      card.append(el('strong', payment.name), el('p', payment.to), el('p', 'Public payment note: ' + payment.memo), link, el('p', 'After paying, paste the transaction ID. Opening a wallet link is not confirmation.'), input, confirm, result);
      $('payments').append(card);
    }
  } catch (error) { if (current === planVersion) $('payment-status').textContent = error?.code ? error.message : 'Select a recipient and enter a valid positive USDC amount. Nothing was charged.'; }
  finally { if (release === active) $('prepare').disabled = false; }
};
async function start() {
  try {
    const inPortal = location.pathname.includes('/__evolve/'), root = inPortal ? new URL('../', location.href) : new URL('./', location.href);
    if (inPortal) { $('open-example').href = root.href; $('open-example').textContent = 'Open this mirrored app'; }
    const [bundle, key] = await Promise.all([
      boundedText(new URL(inPortal ? '__evolve/release.json' : 'demo.release.json', root)),
      boundedText(new URL(inPortal ? '__evolve/publisher.pub.pem' : 'publisher.pub.pem', root), 16_000),
    ]);
    candidate = bundle; await verify(bundle, key, 'mirror');
  } catch (error) { notice('Could not load the example. You can still import a release and public key below.', true); }
}
start();
