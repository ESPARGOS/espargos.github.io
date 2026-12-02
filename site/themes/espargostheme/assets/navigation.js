const mainNavigation = document.getElementById("main-navigation");
const menuButton = document.querySelector('[aria-controls="main-navigation"]');
const desktopLayout = window.matchMedia("(min-width: 992px)");

for (const group of mainNavigation.querySelectorAll("details")) {
	group.addEventListener("pointerenter", (event) => {
		if (desktopLayout.matches && event.pointerType === "mouse") group.open = true;
	});
	group.addEventListener("pointerleave", (event) => {
		if (desktopLayout.matches && event.pointerType === "mouse" && !group.matches(":focus-within")) {
			group.open = false;
		}
	});
	group.addEventListener("focusout", (event) => {
		if (!group.contains(event.relatedTarget)) group.open = false;
	});
}

function closeGroups() {
	for (const group of mainNavigation.querySelectorAll("details[open]")) group.open = false;
}

mainNavigation.addEventListener("hide.bs.collapse", closeGroups);
document.addEventListener("pointerdown", (event) => {
	if (!mainNavigation.contains(event.target)) closeGroups();
});
document.addEventListener("keydown", (event) => {
	if (event.key !== "Escape") return;
	const group = mainNavigation.querySelector("details[open]");
	if (group) {
		group.open = false;
		if (mainNavigation.contains(document.activeElement)) group.querySelector("summary").focus();
	} else if (mainNavigation.classList.contains("show") && menuButton.offsetWidth) {
		menuButton.click();
		menuButton.focus();
	}
});
