if (/^#launch=AGY-[0-9a-f]{16}$/.test(location.hash)) {
  const title = document.title;
  document.title = location.hash.slice(8) + " " + title;
  history.replaceState(null, "", location.pathname + location.search);
  setTimeout(() => {document.title = title}, 5500);
}
if (localStorage.getItem("agy_v2_mask_email") === "1") document.documentElement.classList.add("private");
