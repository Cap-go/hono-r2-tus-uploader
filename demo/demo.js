let upload = null
let uploadIsRunning = false
const toggleBtn = document.querySelector('#toggle-btn')
const input = document.querySelector('input[type=file]')
const progress = document.querySelector('.progress')
const progressBar = progress.querySelector('.bar')
const alertBox = document.querySelector('#support-alert')
const uploadList = document.querySelector('#upload-list')
const chunkInput = document.querySelector('#chunksize')
const parallelInput = document.querySelector('#paralleluploads')
const endpointInput = document.querySelector('#endpoint')

function reset() {
  input.value = ''
  toggleBtn.textContent = 'start upload'
  upload = null
  uploadIsRunning = false
}

function askToResumeUpload(allPreviousUploads, currentUpload, endpoint) {
  // Only saved uploads on this upload's own endpoint can be resumed, so a saved URL
  // for another Worker never receives this upload's token.
  const previousUploads = allPreviousUploads.filter((previousUpload) => sameOrigin(previousUpload.uploadUrl, endpoint))
  if (previousUploads.length === 0) return

  let text = 'You tried to upload this file previously at these times:\n\n'
  previousUploads.forEach((previousUpload, index) => {
    text += `[${index}] ${previousUpload.creationTime}\n`
  })
  text +=
    '\nEnter the corresponding number to resume an upload or press Cancel to start a new upload'

  const answer = prompt(text)
  const index = Number.parseInt(answer, 10)

  if (!Number.isNaN(index) && previousUploads[index]) {
    currentUpload.resumeFromPreviousUpload(previousUploads[index])
  }
}

// True when both URLs have the same scheme, host and port.
function sameOrigin(a, b) {
  try {
    return new URL(a).origin === new URL(b).origin
  } catch {
    return false
  }
}

// Send the credential only over HTTPS, or to a loopback host for local dev.
function isSafeEndpoint(value) {
  let url
  try {
    url = new URL(value)
  } catch {
    return false
  }
  if (url.protocol === 'https:') return true
  return url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
}

// Read the credential from the form for every request, including automatic retries,
// and only attach it when that request goes to a safe target (the upload URL
// returned by the server can differ from the endpoint). Each upload gets its own
// hook, which records the token the request actually sent so the finished
// upload downloads with that token and not whatever the form holds later.
//
// The hook is also bound to the endpoint the upload started with: if the form
// now points at another endpoint, the request is stopped before any header is
// set, so a token typed for the new Worker never reaches the old one. Changing
// only the token for the same endpoint still takes effect on the next request.
function createAuthorization(sent, endpoint) {
  return (req) => {
    if (endpointInput.value !== endpoint) {
      throw new Error('The endpoint changed while this upload was running. Start a new upload for the new endpoint.')
    }
    // Only the endpoint this upload started with ever receives its token, so a
    // saved or server provided URL for another host cannot collect it.
    if (isSafeEndpoint(req.getURL()) && sameOrigin(req.getURL(), endpoint)) {
      const token = document.querySelector('#auth-token').value
      req.setHeader('Authorization', token)
      sent.token = token
    }
  }
}

// Fetch a protected file with the credential it was uploaded with and return a
// blob URL, or null. Binding the token at upload time keeps an old entry from
// sending a newer token (maybe for another Worker) to its original host.
async function fetchWithToken(url, token, endpoint) {
  if (!isSafeEndpoint(url) || !sameOrigin(url, endpoint)) {
    window.alert('Refusing to send the auth token to a non https, non localhost URL.')
    return null
  }
  if (!token) {
    window.alert('No auth token was sent with this upload, so it cannot be downloaded here.')
    return null
  }
  let response
  try {
    response = await fetch(url, { headers: { Authorization: token } })
  } catch (error) {
    window.alert(`Download failed: ${error}`)
    return null
  }
  if (!response.ok) {
    window.alert(`Download failed: ${response.status}`)
    return null
  }
  // The body can still fail after a 200 (connection drop), so read it here too.
  try {
    return URL.createObjectURL(await response.blob())
  } catch (error) {
    window.alert(`Download failed: ${error}`)
    return null
  }
}

function startUpload() {
  const file = input.files[0]
  // Only continue if a file has actually been selected.
  // IE will trigger a change event even if we reset the input element
  // using reset() and we do not want to blow up later.
  if (!file) {
    return
  }

  const endpoint = endpointInput.value
  if (!isSafeEndpoint(endpoint)) {
    window.alert('Use an https endpoint (or http on localhost) so the auth token is not sent in clear text.')
    return
  }
  let chunkSize = Number.parseInt(chunkInput.value, 10)
  if (Number.isNaN(chunkSize)) {
    chunkSize = Number.POSITIVE_INFINITY
  }

  let parallelUploads = Number.parseInt(parallelInput.value, 10)
  if (Number.isNaN(parallelUploads)) {
    parallelUploads = 1
  }

  toggleBtn.textContent = 'pause upload'

  const sent = { token: null }
  // Callbacks use the upload that owns them, never the page wide `upload`, which a
  // newer upload may already have replaced, and only clean up page state they still own.
  let current = null
  const options = {
    endpoint,
    chunkSize,
    onBeforeRequest: createAuthorization(sent, endpoint),
    retryDelays: [0, 1000, 3000, 5000],
    parallelUploads,
    metadata: {
      filename: file.name,
      filetype: file.type,
    },
    onError(error) {
      if (error.originalRequest) {
        if (window.confirm(`Failed because: ${error}\nDo you want to retry?`)) {
          current.start()
          // Only the page's current upload drives the pause and resume button.
          if (upload === current) uploadIsRunning = true
          return
        }
      } else {
        window.alert(`Failed because: ${error}`)
      }

      if (upload === current) reset()
    },
    onProgress(bytesUploaded, bytesTotal) {
      const percentage = ((bytesUploaded / bytesTotal) * 100).toFixed(2)
      progressBar.style.width = `${percentage}%`
      console.log(bytesUploaded, bytesTotal, `${percentage}%`)
    },
    onSuccess() {
      const uploadUrl = current.url
      const uploadToken = sent.token
      const fileName = current.file.name
      const anchor = document.createElement('a')
      anchor.textContent = `Download ${fileName} (${current.file.size} bytes)`
      anchor.href = uploadUrl
      anchor.className = 'btn btn-success'
      // A plain link cannot send the Authorization header, so fetch the file with it.
      anchor.addEventListener('click', async (event) => {
        event.preventDefault()
        const blobUrl = await fetchWithToken(uploadUrl, uploadToken, endpoint)
        if (!blobUrl) return
        const link = document.createElement('a')
        link.href = blobUrl
        link.download = fileName
        link.click()
        URL.revokeObjectURL(blobUrl)
      })
      uploadList.appendChild(anchor)

      if (upload === current) reset()
    },
  }

  current = new tus.Upload(file, options)
  upload = current
  // The lookup belongs to the upload that started it. If another file was chosen
  // meanwhile, this one is dropped instead of being resumed or started.
  current.findPreviousUploads().then((previousUploads) => {
    if (upload !== current) return
    askToResumeUpload(previousUploads, current, endpoint)
    if (upload !== current) return

    current.start()
    uploadIsRunning = true
  })
}

if (!tus.isSupported) {
  alertBox.classList.remove('hidden')
}

if (!toggleBtn) {
  throw new Error('Toggle button not found on this page. Aborting upload-demo. ')
}

toggleBtn.addEventListener('click', (e) => {
  e.preventDefault()

  if (upload) {
    if (uploadIsRunning) {
      upload.abort()
      toggleBtn.textContent = 'resume upload'
      uploadIsRunning = false
    } else {
      upload.start()
      toggleBtn.textContent = 'pause upload'
      uploadIsRunning = true
    }
  } else if (input.files.length > 0) {
    startUpload()
  } else {
    input.click()
  }
})

input.addEventListener('change', startUpload)
