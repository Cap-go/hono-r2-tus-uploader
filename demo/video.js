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

let stopRecording = null
// Blob URLs of finished recordings that are still shown, released on discard or
// when the page is unloaded for good.
const liveBlobUrls = new Set()
window.addEventListener('pagehide', (event) => {
  // A page kept in the back-forward cache comes back as it was, so its URLs must stay valid.
  if (event.persisted) return
  for (const url of liveBlobUrls) URL.revokeObjectURL(url)
  liveBlobUrls.clear()
})
let upload = null
const recordBtn = document.querySelector('#record-btn')
const alertBox = document.querySelector('#support-alert')
const progressBox = document.querySelector('#progress-note')
const uploadList = document.querySelector('#upload-list')
const chunkInput = document.querySelector('#chunksize')
const endpointInput = document.querySelector('#endpoint')

if (!tus.isSupported) {
  alertBox.classList.remove('hidden')
}

if (!recordBtn) {
  throw new Error('Record button not found on this page. Aborting upload-demo.')
}

recordBtn.addEventListener('click', (e) => {
  e.preventDefault()
  if (stopRecording) {
    recordBtn.textContent = 'Start Recording'
    stopRecording()
  } else {
    recordBtn.textContent = 'Stop Recording'
    startStreamUpload()
  }
})

function startUpload(file, endpoint, stopOwnRecording) {
  if (!isSafeEndpoint(endpoint)) {
    window.alert('Use an https endpoint (or http on localhost) so the auth token is not sent in clear text.')
    return
  }
  let chunkSize = Number.parseInt(chunkInput.value, 10)
  if (Number.isNaN(chunkSize)) {
    chunkSize = Number.POSITIVE_INFINITY
  }

  const sent = { token: null }
  // Callbacks use the upload that owns them, never the page wide `upload`, which a
  // newer upload may already have replaced, and only clean up page state they still own.
  let current = null
  const options = {
    resume: false,
    endpoint,
    onBeforeRequest: createAuthorization(sent, endpoint),
    chunkSize,
    retryDelays: [0, 1000, 3000, 5000],
    uploadLengthDeferred: true,
    metadata: {
      filename: 'webcam.webm',
      filetype: 'video/webm',
    },
    onError(error) {
      if (error.originalRequest) {
        if (window.confirm(`Failed because: ${error}\nDo you want to retry?`)) {
          current.start()
          return
        }
      } else {
        window.alert(`Failed because: ${error}`)
      }

      // The upload is over for good: release the camera of the recording that
      // owns it. That only touches its own stream, never a newer recording.
      if (stopOwnRecording) stopOwnRecording()
      if (upload === current) reset()
    },
    onProgress(bytesUploaded) {
      progressBox.textContent = `Uploaded ${bytesUploaded} bytes so far.`
    },
    onSuccess() {
      const listItem = document.createElement('li')

      const video = document.createElement('video')
      video.controls = true
      listItem.appendChild(video)

      const lineBreak = document.createElement('br')
      listItem.appendChild(lineBreak)

      const anchor = document.createElement('a')
      anchor.textContent = `Download ${options.metadata.filename}`
      anchor.download = options.metadata.filename
      anchor.className = 'btn btn-success'
      listItem.appendChild(anchor)

      const retryBtn = document.createElement('button')
      retryBtn.textContent = 'Retry loading'
      retryBtn.className = 'btn'
      retryBtn.hidden = true
      listItem.appendChild(retryBtn)

      const discardBtn = document.createElement('button')
      discardBtn.textContent = 'Discard'
      discardBtn.className = 'btn'
      listItem.appendChild(discardBtn)

      // The blob URL stays valid while the entry can still play or download it,
      // and is revoked once the entry is discarded.
      let entryBlobUrl = null
      let discarded = false

      // Playback and download need the Authorization header. The URL and the token
      // this upload sent are kept here, so a retry works after reset() and never
      // picks up a newer token from the form.
      const uploadUrl = current.url
      const uploadToken = sent.token
      const load = () => {
        retryBtn.hidden = true
        fetchWithToken(uploadUrl, uploadToken, endpoint).then((blobUrl) => {
          if (!blobUrl) {
            retryBtn.hidden = false
            return
          }
          if (discarded) {
            URL.revokeObjectURL(blobUrl)
            return
          }
          entryBlobUrl = blobUrl
          liveBlobUrls.add(blobUrl)
          video.src = blobUrl
          anchor.href = blobUrl
        })
      }
      discardBtn.addEventListener('click', (event) => {
        event.preventDefault()
        discarded = true
        video.pause()
        video.removeAttribute('src')
        video.load()
        anchor.removeAttribute('href')
        listItem.remove()
        if (entryBlobUrl) {
          URL.revokeObjectURL(entryBlobUrl)
          liveBlobUrls.delete(entryBlobUrl)
          entryBlobUrl = null
        }
      })
      retryBtn.addEventListener('click', (event) => {
        event.preventDefault()
        load()
      })
      load()

      uploadList.appendChild(listItem)
      if (upload === current) reset()
    },
  }

  current = new tus.Upload(file, options)
  upload = current
  upload.start()
}

function startStreamUpload() {
  // Check the endpoint before the camera starts, so a rejected setup never leaves it recording.
  // The checked value is captured here so an edit while the camera prompt is open cannot change it.
  const endpoint = endpointInput.value
  if (!isSafeEndpoint(endpoint)) {
    window.alert('Use an https endpoint (or http on localhost) so the auth token is not sent in clear text.')
    recordBtn.textContent = 'Start Recording'
    return
  }
  navigator.mediaDevices
    .getUserMedia({ video: true })
    .then((stream) => {
      const mr = new MediaRecorder(stream)
      const chunks = []
      let done = false
      let onDataAvailable = null

      mr.onerror = onError
      mr.onstop = () => {
        done = true
        if (onDataAvailable) onDataAvailable(readableRecorder.read())
      }
      mr.ondataavailable = (event) => {
        chunks.push(event.data)
        if (onDataAvailable) {
          onDataAvailable(readableRecorder.read())
          onDataAvailable = undefined
        }
      }

      mr.start(1000)

      const readableRecorder = {
        read() {
          if (done && chunks.length === 0) {
            return Promise.resolve({ done: true })
          }

          if (chunks.length > 0) {
            return Promise.resolve({ value: chunks.shift(), done: false })
          }

          return new Promise((resolve) => {
            onDataAvailable = resolve
          })
        },
      }

      const stopThisRecording = () => {
        for (const t of stream.getTracks()) {
          t.stop()
        }
        if (mr.state !== 'inactive') mr.stop()
        if (stopRecording === stopThisRecording) {
          stopRecording = null
          recordBtn.textContent = 'Start Recording'
        }
      }
      stopRecording = stopThisRecording

      startUpload(readableRecorder, endpoint, stopThisRecording)
    })
    .catch(onError)
}

function reset() {
  upload = null
}

function onError(error) {
  console.log(error)
  alert(`An error occurred: ${error}`)

  upload = null
  stopRecording = null
  recordBtn.textContent = 'Start Recording'
}
