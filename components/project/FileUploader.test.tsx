/** @jest-environment jsdom */
import { act, fireEvent, render, waitFor } from "@testing-library/react";
import FileUploader from "./FileUploader";

class MockXMLHttpRequest {
  static instances: MockXMLHttpRequest[] = [];

  method = "";
  url = "";
  headers: Record<string, string> = {};
  body: unknown = null;
  status = 200;
  responseText = JSON.stringify({ files: [], totalFiles: 1 });
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  upload = {
    addEventListener: jest.fn(),
  };

  constructor() {
    MockXMLHttpRequest.instances.push(this);
  }

  open(method: string, url: string) {
    this.method = method;
    this.url = url;
  }

  setRequestHeader(name: string, value: string) {
    this.headers[name] = value;
  }

  send(body: unknown) {
    this.body = body;
    this.onload?.();
  }
}

describe("FileUploader", () => {
  const OriginalXHR = global.XMLHttpRequest;

  beforeEach(() => {
    MockXMLHttpRequest.instances = [];
    global.XMLHttpRequest = MockXMLHttpRequest as unknown as typeof XMLHttpRequest;
  });

  afterEach(() => {
    global.XMLHttpRequest = OriginalXHR;
  });

  it("sends X-Requested-With: XMLHttpRequest header on upload", async () => {
    const onUploadComplete = jest.fn();
    const { container } = render(
      <FileUploader
        courseId="course-1"
        assignmentId="assign-1"
        maxFiles={5}
        maxFileSize={5 * 1024 * 1024}
        currentFileCount={0}
        onUploadComplete={onUploadComplete}
      />
    );

    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    const file = new File(["hello"], "report.txt", { type: "text/plain" });

    fireEvent.change(input, { target: { files: [file] } });

    await waitFor(() => expect(onUploadComplete).toHaveBeenCalledTimes(1));

    expect(MockXMLHttpRequest.instances).toHaveLength(1);
    const xhr = MockXMLHttpRequest.instances[0];
    expect(xhr.method).toBe("POST");
    expect(xhr.url).toBe("/api/courses/course-1/assignments/assign-1/files");
    expect(xhr.headers["X-Requested-With"]).toBe("XMLHttpRequest");
  });

  it("explains a 413 whose body is not JSON", async () => {
    const { container, findByText } = render(
      <FileUploader
        courseId="course-1"
        assignmentId="assign-1"
        maxFiles={5}
        maxFileSize={10 * 1024 * 1024}
        currentFileCount={0}
        onUploadComplete={jest.fn()}
      />
    );
    const input = container.querySelector('input[type="file"]') as HTMLInputElement;

    const send = jest
      .spyOn(MockXMLHttpRequest.prototype, "send")
      .mockImplementation(function (this: MockXMLHttpRequest) {
        this.status = 413;
        this.responseText = "Request Entity Too Large";
        this.onload?.();
      });
    fireEvent.change(input, { target: { files: [new File(["x"], "a.txt")] } });

    expect(await findByText(/too large for the server/i)).toBeInTheDocument();
    send.mockRestore();
  });

  it("sends each file in its own request and keeps those already uploaded when one fails", async () => {
    const onUploadComplete = jest.fn();
    const { container, findByText } = render(
      <FileUploader
        courseId="course-1"
        assignmentId="assign-1"
        maxFiles={5}
        maxFileSize={4 * 1024 * 1024}
        currentFileCount={0}
        onUploadComplete={onUploadComplete}
      />
    );
    const sent: string[] = [];
    const send = jest
      .spyOn(MockXMLHttpRequest.prototype, "send")
      .mockImplementation(function (this: MockXMLHttpRequest, body: unknown) {
        const files = (body as FormData).getAll("files") as File[];
        sent.push(files.map((f) => f.name).join("+"));
        if (sent.length === 2) {
          this.status = 400;
          this.responseText = JSON.stringify({ error: "Bad file" });
        }
        this.onload?.();
      });
    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(input, {
      target: { files: ["a.txt", "b.txt", "c.txt"].map((n) => new File(["x"], n)) },
    });

    expect(
      await findByText("b.txt: Bad file. 1 of 3 files were uploaded.")
    ).toBeInTheDocument();
    expect(sent).toEqual(["a.txt", "b.txt"]);
    expect(onUploadComplete).toHaveBeenCalledTimes(1);
    send.mockRestore();
  });

  it("stays busy until the file list has refreshed", async () => {
    let finishRefresh = () => {};
    const onUploadingChange = jest.fn();
    const { container } = render(
      <FileUploader
        courseId="course-1"
        assignmentId="assign-1"
        maxFiles={5}
        maxFileSize={4 * 1024 * 1024}
        currentFileCount={0}
        onUploadComplete={() => new Promise<void>((resolve) => (finishRefresh = resolve))}
        onUploadingChange={onUploadingChange}
      />
    );
    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    await act(async () => {
      fireEvent.change(input, { target: { files: [new File(["x"], "a.txt")] } });
    });

    expect(onUploadingChange.mock.calls).toEqual([[true]]);
    await act(async () => finishRefresh());
    expect(onUploadingChange.mock.calls).toEqual([[true], [false]]);
  });

  it("rejects extensionless files when allowedFileTypes is configured", () => {
    const onUploadComplete = jest.fn();
    const { container, getByText } = render(
      <FileUploader
        courseId="course-1"
        assignmentId="assign-1"
        maxFiles={5}
        maxFileSize={5 * 1024 * 1024}
        allowedFileTypes={[".pdf"]}
        currentFileCount={0}
        onUploadComplete={onUploadComplete}
      />
    );

    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    const file = new File(["plain"], "README", { type: "text/plain" });

    fireEvent.change(input, { target: { files: [file] } });

    expect(MockXMLHttpRequest.instances).toHaveLength(0);
    expect(getByText(/not allowed/i)).toBeInTheDocument();
  });
});
