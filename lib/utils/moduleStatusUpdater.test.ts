import { Lesson, Module } from "@/lib/models";
import {
  calculateModuleStatus,
  markModuleCompletedIfReady,
  recalculateModuleStatus,
} from "./moduleStatusUpdater";

jest.mock("@/lib/models", () => ({
  Lesson: {
    countDocuments: jest.fn(),
  },
  Module: {
    updateOne: jest.fn(),
  },
}));

const mockCountDocuments = Lesson.countDocuments as jest.Mock;
const mockUpdateOne = Module.updateOne as jest.Mock;

describe("moduleStatusUpdater", () => {
  const moduleId = "507f1f77bcf86cd799439011";

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("enforces status precedence: failed > generating > skeleton > completed", async () => {
    mockCountDocuments
      .mockResolvedValueOnce(1) // failed
      .mockResolvedValueOnce(1) // skeleton
      .mockResolvedValueOnce(1); // generating
    expect(await calculateModuleStatus(moduleId)).toBe("failed");

    mockCountDocuments
      .mockResolvedValueOnce(0)
      .mockResolvedValueOnce(1)
      .mockResolvedValueOnce(1);
    expect(await calculateModuleStatus(moduleId)).toBe("generating");

    mockCountDocuments
      .mockResolvedValueOnce(0)
      .mockResolvedValueOnce(2)
      .mockResolvedValueOnce(0);
    expect(await calculateModuleStatus(moduleId)).toBe("skeleton");

    mockCountDocuments
      .mockResolvedValueOnce(0)
      .mockResolvedValueOnce(0)
      .mockResolvedValueOnce(0);
    expect(await calculateModuleStatus(moduleId)).toBe("completed");
  });

  it("recalculateModuleStatus writes the calculated status to the module", async () => {
    mockCountDocuments
      .mockResolvedValueOnce(1)
      .mockResolvedValueOnce(0)
      .mockResolvedValueOnce(0);

    const status = await recalculateModuleStatus(moduleId);

    expect(status).toBe("failed");
    expect(mockUpdateOne).toHaveBeenCalledWith(
      expect.objectContaining({ _id: moduleId }),
      { $set: { contentStatus: "failed" } }
    );
  });

  it("markModuleCompletedIfReady only marks completed when zero incomplete lessons remain", async () => {
    mockCountDocuments.mockResolvedValueOnce(1);
    expect(await markModuleCompletedIfReady(moduleId)).toBe(false);
    expect(mockUpdateOne).not.toHaveBeenCalled();

    mockCountDocuments.mockResolvedValueOnce(0);
    expect(await markModuleCompletedIfReady(moduleId)).toBe(true);
    expect(mockUpdateOne).toHaveBeenCalledWith(
      expect.objectContaining({ _id: moduleId }),
      { $set: { contentStatus: "completed" } }
    );
  });
});
