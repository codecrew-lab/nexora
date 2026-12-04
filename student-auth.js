// NEXORA student authentication.
// Student identity is established by a server-issued session, never by localStorage alone.
const NEXORA_STUDENT_EMAIL_SUFFIX = "@students.pulse.app";

function NEXORAStudentEmail(code) {
  return String(code || "").trim().toLowerCase() + NEXORA_STUDENT_EMAIL_SUFFIX;
}

function NEXORAShowLogin(message = "") {
  // Signing in did not complete: no welcome (welcome.js).
  window.NexoraWelcome?.cancel();
  document.body.className = "";
  document.body.innerHTML = `
    <main class="auth-screen">
      <section class="auth-panel" aria-labelledby="NEXORAStudentLoginTitle">
        <div class="brand"><img src="pwa-icon.svg" alt="" width="24" height="24"><span>NEXORA</span></div>
        <div>
          <h1 id="NEXORAStudentLoginTitle">Student sign in</h1>
          <p class="lede">Use the student code and password from your teacher.</p>
        </div>
        <form id="NEXORAStudentLoginForm">
          <label class="field"><span>Student code</span>
            <input id="NEXORAStudentCode" autocomplete="username" autocapitalize="characters" required placeholder="CLASS8-1234">
          </label>
          <label class="field"><span>Password</span>
            <input id="NEXORAStudentPassword" type="password" autocomplete="current-password" required>
          </label>
          <p id="NEXORAStudentAuthError" role="alert" data-tone="error">${message.replace(/[&<>"]/g, ch => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[ch]))}</p>
          <button id="NEXORAStudentLoginButton" class="btn btn-primary" type="submit">Sign in</button>
        </form>
        <div class="auth-foot"><span>Forgot your password? Ask your teacher to reset it.</span><div id="portalSwitcherSlot"></div></div>
      </section>
    </main>`;

  document.getElementById("NEXORAStudentLoginForm").addEventListener("submit", NEXORAStudentSignIn);
}

async function NEXORAStudentSignIn(event) {
  event.preventDefault();
  const codeInput = document.getElementById("NEXORAStudentCode");
  const passwordInput = document.getElementById("NEXORAStudentPassword");
  const errorBox = document.getElementById("NEXORAStudentAuthError");
  const button = document.getElementById("NEXORAStudentLoginButton");
  const code = codeInput.value.trim().toUpperCase();
  const password = passwordInput.value;

  if (!code || !password || !nexoraClient) {
    errorBox.textContent = !nexoraClient
      ? "The secure login service is unavailable. Please try again later."
      : "Enter your student code and password.";
    return;
  }

  button.disabled = true;
  button.textContent = "Signing in…";
  errorBox.textContent = "";

  try {
    const { data, error } = await nexoraClient.auth.signInWithPassword({
      email: NEXORAStudentEmail(code),
      password
    });

    if (error || !data?.user) {
      console.warn("NEXORA student authentication was rejected.", error?.status || "");
      errorBox.textContent = error?.message?.toLowerCase().includes("fetch")
        ? "Could not reach the secure login service. Check your internet connection and try again."
        : "Sign-in failed. Check the student code and password, or ask your teacher to reset them.";
      passwordInput.value = "";
      return;
    }

    const { data: profile, error: profileError } = await nexoraClient
      .from("students")
      .select("id,student_name,class_name,student_code,study_hours,attendance_pct,teacher_request,areas_to_improve")
      .eq("auth_user_id", data.user.id)
      .maybeSingle();

    if (profileError) {
      console.error("NEXORA student profile verification failed.", profileError.code || profileError.message);
      await nexoraClient.auth.signOut();
      errorBox.textContent = "Your login was accepted, but your student profile could not be verified. Please contact your teacher.";
      return;
    }

    if (!profile) {
      await nexoraClient.auth.signOut();
      errorBox.textContent = "This login is not linked to an active student record. Please contact your teacher.";
      return;
    }

    localStorage.setItem("auraway_student_code", profile.student_code);
    localStorage.setItem("auraway_student_profile", JSON.stringify(profile));
    // A short welcome plays once the page has reloaded with this profile (welcome.js).
    window.NexoraWelcome?.expect("student");
    window.location.reload();
  } catch (error) {
    console.error("NEXORA student sign-in request failed.", error?.name || "UnknownError");
    errorBox.textContent = "A connection error interrupted sign-in. Please check your internet and try again.";
    passwordInput.value = "";
  } finally {
    button.disabled = false;
    button.textContent = "Sign in";
  }
}

async function NEXORAInitializeStudentAuth() {
  const currentPage = window.location.pathname.split("/").pop() || "index.html";
  if (["teacher.html", "parent.html", "portals.html"].includes(currentPage)) return;

  if (!nexoraClient) {
    NEXORAShowLogin("The secure login service is unavailable. Please try again later.");
    return;
  }

  const { data: sessionData, error: sessionError } = await nexoraClient.auth.getSession();
  const session = sessionData?.session;
  if (sessionError || !session) {
    localStorage.removeItem("auraway_student_code");
    localStorage.removeItem("auraway_student_profile");
    NEXORAShowLogin();
    return;
  }

  const { data: profile, error } = await nexoraClient
    .from("students")
    .select("id,student_name,class_name,student_code,study_hours,attendance_pct,teacher_request,areas_to_improve")
    .eq("auth_user_id", session.user.id)
    .maybeSingle();

  if (error || !profile) {
    await nexoraClient.auth.signOut();
    localStorage.removeItem("auraway_student_code");
    localStorage.removeItem("auraway_student_profile");
    NEXORAShowLogin("This account is not linked to a student record. Ask your teacher for help.");
    return;
  }

  localStorage.setItem("auraway_student_code", profile.student_code);
  localStorage.setItem("auraway_student_profile", JSON.stringify(profile));
  window.NEXORA_CURRENT_STUDENT = profile;
  window.PULSE_CURRENT_STUDENT = profile;
  NEXORAAddStudentAccountControls();
  NEXORAInitSiblingLinkForm();
  NEXORALoadSiblingAccounts();
  // Welcome by name on every visit, and always straight after signing in (welcome.js).
  window.NexoraWelcome?.opened({ role: "student", name: profile.student_name, force: !!window.NexoraWelcome?.pending("student") });
  window.dispatchEvent(new CustomEvent("NEXORAStudentReady", { detail: { profile } }));
  window.dispatchEvent(new CustomEvent("pulseStudentReady", { detail: { profile } }));
}

// Opens the sibling accounts dialog on the dashboard, or goes there from other pages.
function NEXORAOpenSiblings() {
  const section = document.getElementById("NEXORASiblingAccounts");
  if (!section) { window.location.href = "index.html#siblings"; return; }
  if (typeof section.showModal === "function" && !section.open) section.showModal();
  else section.setAttribute("open", "");
}

// Siblings and Sign out go at the bottom of the sidebar (like the teacher portal),
// or into the page header on pages without a sidebar.
function NEXORAAddStudentAccountControls() {
  const sidebarFoot = document.querySelector("#aurawaySidebar .sidebar-foot");
  const header = sidebarFoot || document.querySelector(".topbar-actions") || document.querySelector(".header-bar");
  if (!header || document.getElementById("NEXORAStudentAccountControls")) return;
  const wrap = document.createElement("div");
  wrap.id = "NEXORAStudentAccountControls";
  if (sidebarFoot) wrap.style.cssText = "display:grid;gap:2px;";
  const buttonClass = sidebarFoot ? "btn btn-ghost" : "btn";
  const siblingsButton = document.createElement("button");
  siblingsButton.type = "button";
  siblingsButton.className = buttonClass;
  siblingsButton.textContent = "Siblings";
  siblingsButton.addEventListener("click", () => { window.NexoraNav?.close(); NEXORAOpenSiblings(); });
  const button = document.createElement("button");
  button.type = "button";
  button.className = buttonClass;
  button.textContent = "Sign out";
  button.addEventListener("click", studentLogout);
  wrap.append(siblingsButton, button);
  header.appendChild(wrap);
}


async function NEXORALoadSiblingAccounts() {
  const section = document.getElementById("NEXORASiblingAccounts");
  if (!section || !nexoraClient) return;
  const list = section.querySelector("[data-sibling-list]");
  if (!list) return;
  list.textContent = "Loading linked accounts…";
  const { data, error } = await nexoraClient.rpc("pulse_get_my_siblings");
  if (error) { list.textContent = "Sibling accounts are temporarily unavailable."; return; }
  if (!data?.length) {
    list.textContent = "No sibling accounts linked yet.";
    return;
  }
  list.replaceChildren();
  data.forEach(sibling => {
    const card = document.createElement("div");
    card.className = "row";
    const info = document.createElement("div");
    info.className = "row-main";
    const name = document.createElement("div");
    name.className = "row-title";
    const klass = document.createElement("span");
    klass.className = "row-meta";
    name.textContent = sibling.student_name || "Student";
    klass.textContent = sibling.class_name || "Class not set";
    info.append(name, klass);
    const button = document.createElement("button");
    button.type = "button";
    button.className = "btn btn-sm";
    button.textContent = "Switch";
    button.addEventListener("click", () => NEXORAOpenSiblingSwitch(sibling));
    card.append(info, button);
    list.append(card);
  });
}

async function NEXORAFinishSiblingAuthentication(code, password, targetId, requestId, panel) {
  const message = panel.querySelector("[data-switch-message]");
  const submit = panel.querySelector('button[type="submit"]');
  const { data: signedIn, error: signInError } = await nexoraClient.auth.signInWithPassword({
    email: NEXORAStudentEmail(code),
    password
  });
  if (signInError || !signedIn?.user) {
    message.textContent = "Sign-in failed. Check the student code and password.";
    panel.elements.password.value = "";
    submit.disabled = false;
    return;
  }
  if (requestId) {
    const { error: approvalError } = await nexoraClient.rpc("pulse_approve_sibling_link_request", {
      p_request_id: requestId
    });
    if (approvalError) {
      await nexoraClient.auth.signOut();
      localStorage.removeItem("auraway_student_code");
      localStorage.removeItem("auraway_student_profile");
      NEXORAShowLogin("Sibling verification could not be completed. Please sign in again.");
      return;
    }
  }
  const { data: profile, error: profileError } = await nexoraClient
    .from("students")
    .select("id,student_name,class_name,student_code,study_hours,attendance_pct,teacher_request,areas_to_improve")
    .eq("auth_user_id", signedIn.user.id)
    .maybeSingle();
  if (profileError || !profile || (targetId && Number(profile.id) !== Number(targetId))) {
    await nexoraClient.auth.signOut();
    localStorage.removeItem("auraway_student_code");
    localStorage.removeItem("auraway_student_profile");
    NEXORAShowLogin("The account could not be verified. Please sign in again.");
    return;
  }
  localStorage.setItem("auraway_student_code", profile.student_code);
  localStorage.setItem("auraway_student_profile", JSON.stringify(profile));
  window.location.reload();
}

function NEXORAInitSiblingLinkForm() {
  const section = document.getElementById("NEXORASiblingAccounts");
  const panel = section?.querySelector("[data-sibling-link-form]");
  if (!panel || panel.dataset.bound === "true") return;
  panel.dataset.bound = "true";
  panel.addEventListener("submit", async event => {
    event.preventDefault();
    const code = String(panel.elements.code.value || "").trim().toUpperCase();
    const password = panel.elements.password.value;
    const message = panel.querySelector("[data-switch-message]");
    const submit = panel.querySelector('button[type="submit"]');
    if (!code || !password) return;
    submit.disabled = true;
    message.textContent = "Verifying the sibling account…";
    const { data: requestId, error: requestError } = await nexoraClient.rpc("pulse_request_sibling_link", {
      p_sibling_code: code
    });
    if (requestError || !requestId) {
      message.textContent = requestError?.message?.includes("already linked")
        ? "These accounts are already linked. Use Switch account below."
        : "Could not start verification. Check the sibling code and try again.";
      submit.disabled = false;
      return;
    }
    await NEXORAFinishSiblingAuthentication(code, password, null, requestId, panel);
  });
}

function NEXORAOpenSiblingSwitch(sibling) {
  const section = document.getElementById("NEXORASiblingAccounts");
  if (!section) return;
  let panel = section.querySelector("[data-sibling-switch]");
  if (!panel) {
    panel = document.createElement("form");
    panel.dataset.siblingSwitch = "true";
    panel.className = "form-stack section";
    panel.innerHTML = '<h3></h3><label class="field"><span>Sibling student code</span><input name="code" required autocomplete="username"></label><label class="field"><span>Sibling password</span><input name="password" type="password" required autocomplete="current-password"></label><p data-switch-message role="status" class="msg"></p><div class="form-actions"><button class="btn btn-primary" type="submit">Verify and switch</button><button class="btn" type="button" data-switch-cancel>Cancel</button></div>';
    panel.addEventListener("submit", async event => {
      event.preventDefault();
      const code = String(panel.elements.code.value || "").trim().toUpperCase();
      const password = panel.elements.password.value;
      const submit = panel.querySelector('button[type="submit"]');
      if (!code || !password) return;
      submit.disabled = true;
      panel.querySelector("[data-switch-message]").textContent = "Checking linked account…";
      const { data: allowed, error: verifyError } = await nexoraClient.rpc("pulse_is_linked_sibling_code", {
        p_student_code: code
      });
      if (verifyError || allowed !== true) {
        panel.querySelector("[data-switch-message]").textContent = "This account is not linked yet. Use Add a sibling first.";
        submit.disabled = false;
        return;
      }
      await NEXORAFinishSiblingAuthentication(code, password, panel.dataset.targetStudentId, null, panel);
    });
    panel.querySelector("[data-switch-cancel]").addEventListener("click", () => {
      panel.reset();
      panel.remove();
    });
    (section.querySelector(".dialog-body") || section).append(panel);
  }
  panel.dataset.targetStudentId = String(sibling.student_id);
  panel.querySelector("h3").textContent = "Switch to " + (sibling.student_name || "sibling");
  panel.elements.code.value = "";
  panel.elements.password.value = "";
  panel.querySelector("[data-switch-message]").textContent = "Enter this linked sibling's credentials to switch accounts.";
  panel.scrollIntoView({ behavior: "smooth", block: "center" });
  panel.elements.code.focus();
}

async function studentLogout() {
  // Stop this student's notifications on this device before signing out.
  const code = window.NEXORA_CURRENT_STUDENT?.student_code;
  if (code && window.NEXORAPush) await NEXORAPush.disable("student", code).catch(() => {});
  if (nexoraClient) await nexoraClient.auth.signOut();
  localStorage.removeItem("auraway_student_code");
  localStorage.removeItem("auraway_student_profile");
  NEXORAShowLogin("You have signed out.");
}

document.addEventListener("DOMContentLoaded", NEXORAInitializeStudentAuth, { once: true });
