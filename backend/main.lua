-- Klass theme bridge for Steam Linux Transparency.
--
-- Klass's theme-integrate.py writes the active theme state and generated
-- Steam CSS to ~/.local/state/klass/steam-theme.{json,css}. The frontend polls
-- these two files and injects the CSS into every Steam window, so opaque
-- themes and Glass/opaque switches work without patching Steam or QuickCSS.

-- Millennium's Lua host is normally spawned from Steam's main thread at
-- startup, but plugin restarts (starlight HMR, the plugin manager) spawn it
-- from a short-lived RPC worker thread. The host sets PR_SET_PDEATHSIG, so
-- when that worker exits the kernel sends SIGHUP; poll() is interrupted with
-- EINTR and the host's event loop treats it as EOF and exits. Clear
-- PR_SET_PDEATHSIG so the backend survives live plugin restarts. The process
-- still exits on its own when the parent closes the IPC socket.
pcall(function()
    local ffi = require("ffi")
    ffi.cdef[[
        int prctl(int option, unsigned long arg2, unsigned long arg3,
                  unsigned long arg4, unsigned long arg5);
    ]]
    -- PR_SET_PDEATHSIG = 1; arg2 = 0 clears the signal.
    ffi.C.prctl(1, 0, 0, 0, 0)
end)

local millennium = require("millennium")
local utils = require("utils")

local function state_dir()
    local base = os.getenv("XDG_STATE_HOME")
    if not base or base == "" then
        base = (os.getenv("HOME") or "") .. "/.local/state"
    end
    return base .. "/klass"
end

---@ffi
---@return string
function klass_theme_json()
    local content = utils.read_file(state_dir() .. "/steam-theme.json")
    return content or ""
end

---@ffi
---@return string
function klass_theme_css()
    local content = utils.read_file(state_dir() .. "/steam-theme.css")
    return content or ""
end

-- Millennium applies these patches in memory when the SharedJSContext bundle is
-- served. Patching PopupManager::CreatePopup there adds the ARGB bits to the
-- main window and every popup before the plugin frontend itself has loaded.
local POPUP_CREATION_FLAGS = [=[((/^(notificationtoasts_|desktopoverlay_|gamepadoverlay|overlay_|vr_|RemoteVideo|VRNotification|contextmenu_)/i.test(String(arguments[0]))?arguments[1].eCreationFlags:(((arguments[1].eCreationFlags??0)|4194304|256)>>>0)))]=]

local function on_load()
    millennium.ready()
end

return {
    on_load = on_load,
    patches = {
        {
            file = [=[.*chunk~1fa4b8f2ff\.js]=],
            find = [=[createflags=`\+[A-Za-z_$][\w$]*\.eCreationFlags]=],
            transforms = {
                {
                    match = [=[createflags=`\+[A-Za-z_$][\w$]*\.eCreationFlags]=],
                    replace = "createflags=`+" .. POPUP_CREATION_FLAGS,
                },
            },
        },
        {
            file = [=[.*sp\.js]=],
            find = [=[createflags="\+[A-Za-z_$][\w$]*\.eCreationFlags]=],
            transforms = {
                {
                    match = [=[createflags="\+[A-Za-z_$][\w$]*\.eCreationFlags]=],
                    replace = "createflags=\"" .. POPUP_CREATION_FLAGS,
                },
            },
        },
    },
}
