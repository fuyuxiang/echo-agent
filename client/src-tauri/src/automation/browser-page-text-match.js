expected => {
  const normalize = text => text.replace(/\s+/g, " ").trim();
  const target = normalize(expected);
  const body = document.body;
  return Boolean(target && body?.getClientRects().length && normalize(body.innerText).includes(target));
}
